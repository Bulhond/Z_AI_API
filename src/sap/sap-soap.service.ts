import { Injectable } from '@nestjs/common';
import axios from 'axios';
import * as net from 'net';
import * as tls from 'tls';

export interface SapCredentials {
  host: string;
  client: string;
  username: string;
  password: string;
}

export interface SapSystemInfo {
  sysId: string;
  release: string;
  host: string;
  dbSystem: string;
  opsys: string;
}

export interface SapTableField {
  fieldName: string;
  fieldText: string;
  dataType: string;
  length: number;
  domName: string;
}

export interface SapEntityTypeProperty {
  name: string;
  type: string;
  nullable: boolean;
}

export interface SapEntitySetDetail {
  name: string;
  entityType: string;
  creatable: boolean;
  updatable: boolean;
  deletable: boolean;
  searchable: boolean;
  properties: SapEntityTypeProperty[];
}

export interface SapODataMetadata {
  serviceName: string;
  entitySets: SapEntitySetDetail[];
  entityTypes: string[];
  functionImports: string[];
}

// ─── Monitor types ────────────────────────────────────────────────────────────

export interface SapSystemLog {
  timestamp: string;
  type: string;
  typeDesc: string;
  user: string;
  client: string;
  terminalId: string;
  message: string;
  tcode: string;
  program: string;
}

export interface SapDump {
  dumpId: string;
  timestamp: string;
  user: string;
  client: string;
  program: string;
  exception: string;
  shortText: string;
  tcode: string;
  host: string;
  isNew: boolean;
}

export interface SapBackgroundJob {
  jobName: string;
  jobId: string;
  status: 'active' | 'finished' | 'cancelled' | 'ready' | 'scheduled' | 'unknown';
  statusText: string;
  user: string;
  startTime: string;
  endTime: string;
  duration: string;
  steps: number;
}

export interface SapMonitorData {
  fetchedAt: string;
  systemLogs: SapSystemLog[];
  dumps: SapDump[];
  backgroundJobs: SapBackgroundJob[];
  errors: { source: string; message: string }[];
}

@Injectable()
export class SapSoapService {
  private readonly cache = new Map<string, { data: any; expiry: number }>();
  private readonly TTL_MS = 5 * 60 * 1000;

  private fromCache<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (entry && entry.expiry > Date.now()) return entry.data as T;
    this.cache.delete(key);
    return null;
  }

  private toCache(key: string, data: any): void {
    this.cache.set(key, { data, expiry: Date.now() + this.TTL_MS });
  }

  private escapeXml(str: string): string {
    return str
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  private extractXmlValue(xml: string, tag: string): string {
    const match = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\/${tag}>`, 's'));
    return match ? match[1].trim() : '';
  }

  private buildSoapEnvelope(functionModule: string, params: Record<string, string> = {}): string {
    const paramsXml = Object.entries(params)
      .map(([k, v]) => `      <${k}>${this.escapeXml(v)}</${k}>`)
      .join('\n');
    return `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:urn="urn:sap-com:document:sap:rfc:functions">
  <soapenv:Header/>
  <soapenv:Body>
    <urn:${functionModule}>
${paramsXml}
    </urn:${functionModule}>
  </soapenv:Body>
</soapenv:Envelope>`;
  }

  private async callRfc(
    credentials: SapCredentials,
    functionModule: string,
    params: Record<string, string> = {},
    tableParams: Record<string, any[]> = {},
  ): Promise<string> {
    let tablesXml = '';
    for (const [tableName, rows] of Object.entries(tableParams)) {
      if (rows.length === 0) continue;
      const rowsXml = rows.map(row => {
        const fields = Object.entries(row)
          .map(([k, v]) => `          <${k}>${this.escapeXml(String(v ?? ''))}</${k}>`)
          .join('\n');
        return `        <item>\n${fields}\n        </item>`;
      }).join('\n');
      tablesXml += `      <${tableName}>\n${rowsXml}\n      </${tableName}>\n`;
    }

    const paramsXml = Object.entries(params)
      .map(([k, v]) => `      <${k}>${this.escapeXml(v)}</${k}>`)
      .join('\n');

    const body = `<?xml version="1.0" encoding="utf-8"?>
<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"
                  xmlns:urn="urn:sap-com:document:sap:rfc:functions">
  <soapenv:Header/>
  <soapenv:Body>
    <urn:${functionModule}>
${paramsXml}
${tablesXml}
    </urn:${functionModule}>
  </soapenv:Body>
</soapenv:Envelope>`;

    return new Promise((resolve, reject) => {
      const urlStr = `http://${credentials.host.trim()}/sap/bc/soap/rfc?sap-client=${credentials.client.trim()}`;
      const urlObj = new URL(urlStr);
      const isHttps = urlObj.protocol === 'https:';
      const port = urlObj.port ? parseInt(urlObj.port, 10) : (isHttps ? 443 : 80);
      
      const auth = Buffer.from(`${credentials.username.trim()}:${credentials.password}`).toString('base64');
      const bodyBuffer = Buffer.from(body, 'utf-8');

      const request = [
        `POST ${urlObj.pathname}${urlObj.search} HTTP/1.1`,
        `Host: ${urlObj.hostname}:${port}`,
        `Authorization: Basic ${auth}`,
        `Content-Type: text/xml; charset=utf-8`,
        `SOAPAction: ""`,
        `Content-Length: ${bodyBuffer.length}`,
        `Connection: close`,
        '',
        ''
      ].join('\r\n') + body;

      let responseData = Buffer.alloc(0);

      const socket = isHttps 
        ? tls.connect({ host: urlObj.hostname, port, rejectUnauthorized: false })
        : net.connect({ host: urlObj.hostname, port });

      socket.setTimeout(30_000);

      socket.on('connect', () => {
        socket.write(request);
      });

      socket.on('data', (chunk) => {
        responseData = Buffer.concat([responseData, chunk]);
      });

      socket.on('end', () => {
        const responseString = responseData.toString('utf-8');
        const headerEndIdx = responseString.indexOf('\r\n\r\n');
        
        if (headerEndIdx === -1) {
          return reject(new Error('Не удалось получить HTTP-заголовки из ответа SAP'));
        }

        const headersPart = responseString.substring(0, headerEndIdx);
        const httpStatusMatch = headersPart.match(/^HTTP\/\d\.\d (\d+)/);
        const statusCode = httpStatusMatch ? parseInt(httpStatusMatch[1], 10) : 0;
        
        let rawBody = responseString.substring(headerEndIdx + 4);
        
        if (headersPart.toLowerCase().includes('transfer-encoding: chunked')) {
           let unchunked = '';
           let pos = 0;
           while (pos < rawBody.length) {
             const lineEnd = rawBody.indexOf('\r\n', pos);
             if (lineEnd === -1) break;
             const sizeHex = rawBody.substring(pos, lineEnd).trim();
             const size = parseInt(sizeHex, 16);
             if (size === 0 || isNaN(size)) break;
             unchunked += rawBody.substring(lineEnd + 2, lineEnd + 2 + size);
             pos = lineEnd + 2 + size + 2;
           }
           rawBody = unchunked || rawBody;
        }

        if (statusCode >= 400) {
          const faultMatch = rawBody.match(/<faultstring[^>]*>([^<]+)<\/faultstring>/i);
          if (faultMatch) return reject(new Error(`SAP RFC ошибка: ${faultMatch[1]}`));
          return reject(new Error(`SAP вернул HTTP ${statusCode}`));
        }

        resolve(rawBody);
      });

      socket.on('error', (err) => reject(err));
      socket.on('timeout', () => {
        socket.destroy();
        reject(new Error('SAP RFC timeout'));
      });
    });
  }

  // ─── Мониторинг SAP: SM21 / ST22 / SM37 ──────────────────────────────────────

  /**
   * Комплексный мониторинг SAP системы.
   * Запрашивает параллельно: системный лог (SM21), дампы (ST22), фоновые задания (SM37).
   * Используется как для отображения в UI, так и для контекста AI.
   *
   * @param hoursBack — глубина выборки в часах (по умолчанию 1)
   * @param jobUser   — фильтр заданий по пользователю ('' = все задания)
   */
  async getMonitorData(
    credentials: SapCredentials,
    hoursBack: number = 1,
    jobUser: string = '',
  ): Promise<SapMonitorData> {
    const cacheKey = `monitor:${credentials.host}:${credentials.client}:${hoursBack}:${jobUser}`;
    const cached = this.fromCache<SapMonitorData>(cacheKey);
    if (cached) return cached;

    const fetchedAt = new Date().toISOString();
    const errors: { source: string; message: string }[] = [];

    const [systemLogs, dumps, backgroundJobs] = await Promise.allSettled([
      this.getSystemLogs(credentials, hoursBack),
      this.getDumps(credentials, hoursBack),
      this.getBackgroundJobs(credentials, hoursBack, jobUser),
    ]);

    const result: SapMonitorData = {
      fetchedAt,
      systemLogs: systemLogs.status === 'fulfilled' ? systemLogs.value : [],
      dumps: dumps.status === 'fulfilled' ? dumps.value : [],
      backgroundJobs: backgroundJobs.status === 'fulfilled' ? backgroundJobs.value : [],
      errors,
    };

    if (systemLogs.status === 'rejected') {
      errors.push({ source: 'SM21', message: (systemLogs.reason as Error).message });
    }
    if (dumps.status === 'rejected') {
      errors.push({ source: 'ST22', message: (dumps.reason as Error).message });
    }
    if (backgroundJobs.status === 'rejected') {
      errors.push({ source: 'SM37', message: (backgroundJobs.reason as Error).message });
    }

    // Кешируем на 1 минуту (монитор — живые данные)
    this.cache.set(cacheKey, { data: result, expiry: Date.now() + 60_000 });
    return result;
  }

  /**
   * SM21 — Системный лог.
   * RFC: RSLG_READ_FILE_ONLINE (стандартный, доступен в большинстве систем)
   */
  private async getSystemLogs(
    credentials: SapCredentials,
    hoursBack: number,
  ): Promise<SapSystemLog[]> {
    // Возвращаем пустой массив напрямую, чтобы предотвратить дампы CALL_FUNCTION_NOT_FOUND.
    // Система не поддерживает стандартные RFC модули для чтения системного лога (SM21).
    console.warn(`⚠️ Мониторинг SM21 отключен для этого SAP сервера (отсутствуют RFC модули).`);
    return [];
  }

  private parseSystemLogXml(xml: string): SapSystemLog[] {
    const logs: SapSystemLog[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;

    while ((m = itemRegex.exec(xml)) !== null) {
      const item = m[1];
      const get = (tag: string) => this.extractXmlValue(item, tag);

      const timestamp = get('LOG_DATE') && get('LOG_TIME')
        ? `${get('LOG_DATE').slice(0, 4)}-${get('LOG_DATE').slice(4, 6)}-${get('LOG_DATE').slice(6, 8)} ${get('LOG_TIME').slice(0, 2)}:${get('LOG_TIME').slice(2, 4)}:${get('LOG_TIME').slice(4, 6)}`
        : get('TIMESTAMP') || '';

      const message = get('SYSLOG_MSG') || get('MSG') || get('MESSAGE') || get('TEXT') || '';
      if (!message && !timestamp) continue;

      logs.push({
        timestamp,
        type: get('MSG_TYPE') || get('TYPE') || '',
        typeDesc: get('MSG_CLASS') || get('CLASS') || '',
        user: get('LOG_USER') || get('UNAME') || '',
        client: get('LOG_CLIENT') || get('MANDT') || '',
        terminalId: get('TERMINAL') || get('TERM') || '',
        message: message.slice(0, 200),
        tcode: get('TCODE') || '',
        program: get('PROG') || get('REPID') || '',
      });
    }

    return logs.slice(0, 50); // Ограничиваем вывод
  }

  /**
   * ST22 — Дампы ABAP (ABAP Runtime Error).
   * RFC: SYSTEM_RUNTIME_ERROR_LIST
   */
  private async getDumps(
    credentials: SapCredentials,
    hoursBack: number,
  ): Promise<SapDump[]> {
    // Возвращаем пустой массив напрямую, чтобы предотвратить дампы CALL_FUNCTION_NOT_FOUND.
    // Система не поддерживает стандартные RFC модули для чтения дампов (ST22).
    console.warn(`⚠️ Мониторинг ST22 отключен для этого SAP сервера (отсутствуют RFC модули).`);
    return [];
  }

  private parseDumpsXml(xml: string): SapDump[] {
    const dumps: SapDump[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;

    while ((m = itemRegex.exec(xml)) !== null) {
      const item = m[1];
      const get = (tag: string) => this.extractXmlValue(item, tag);

      const datePart = get('DATUM') || get('DATE') || '';
      const timePart = get('UZEIT') || get('TIME') || '';
      const timestamp = datePart
        ? `${datePart.slice(0, 4)}-${datePart.slice(4, 6)}-${datePart.slice(6, 8)} ${timePart.slice(0, 2)}:${timePart.slice(2, 4)}:${timePart.slice(4, 6)}`
        : '';

      const exception = get('EXCEPT') || get('EXCEPTION') || get('ERROR_TYPE') || '';
      const shortText = get('SHORT_TEXT') || get('SHORTDESC') || get('ERRMSG') || exception;

      if (!exception && !shortText) continue;

      dumps.push({
        dumpId: get('DUMP_ID') || get('ID') || `${datePart}${timePart}`,
        timestamp,
        user: get('UNAME') || get('USER') || '',
        client: get('MANDT') || get('CLIENT') || '',
        program: get('REPID') || get('PROG') || get('PROGRAM') || '',
        exception,
        shortText: shortText.slice(0, 200),
        tcode: get('TCODE') || '',
        host: get('HOSTNAME') || get('HOST') || '',
        isNew: get('NEW_DUMP') === 'X' || get('STATUS') === 'NEW',
      });
    }

    return dumps.slice(0, 30);
  }

  /**
   * SM37 — Обзор фоновых заданий.
   * RFC: BP_JOB_SELECT + BP_JOB_LIST
   */
  private async getBackgroundJobs(
    credentials: SapCredentials,
    hoursBack: number,
    filterUser: string = '',
  ): Promise<SapBackgroundJob[]> {
    const now = new Date();
    const from = new Date(now.getTime() - hoursBack * 60 * 60 * 1000);

    let xml: string;
    try {
      // Сразу используем BAPI, так как BP_JOB_LIST отсутствует
      xml = await this.callRfc(credentials, 'BAPI_XBP_JOB_SELECT', {
        JOB_SELECT_PARAM: '',
        ...(filterUser ? { JOBCREATOR: filterUser.toUpperCase() } : {}),
      });
    } catch (err: any) {
      throw new Error(`BAPI_XBP_JOB_SELECT недоступен: ${err.message}`);
    }

    return this.parseJobsXml(xml);
  }

  private parseJobsXml(xml: string): SapBackgroundJob[] {
    const jobs: SapBackgroundJob[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
    let m: RegExpExecArray | null;

    while ((m = itemRegex.exec(xml)) !== null) {
      const item = m[1];
      const get = (tag: string) => this.extractXmlValue(item, tag);

      const jobName = get('JOBNAME') || get('JOB_NAME') || '';
      if (!jobName) continue;

      const statusRaw = get('STATUS') || get('JOB_STATUS') || '';
      const statusMap: Record<string, SapBackgroundJob['status']> = {
        'A': 'active', 'F': 'finished', 'C': 'cancelled',
        'P': 'ready', 'S': 'scheduled', 'R': 'active',
      };
      const status: SapBackgroundJob['status'] = statusMap[statusRaw] || 'unknown';

      const statusTextMap: Record<SapBackgroundJob['status'], string> = {
        active: 'Выполняется', finished: 'Завершено', cancelled: 'Отменено',
        ready: 'Готово', scheduled: 'Запланировано', unknown: 'Неизвестно',
      };

      const startDate = get('STRTDATE') || get('START_DATE') || '';
      const startTime = get('STRTTIME') || get('START_TIME') || '';
      const endDate = get('ENDDATE') || get('END_DATE') || '';
      const endTime = get('ENDTIME') || get('END_TIME') || '';

      const fmtDateTime = (d: string, t: string) =>
        d ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}` : '';

      jobs.push({
        jobName,
        jobId: get('JOBCOUNT') || get('JOB_ID') || '',
        status,
        statusText: statusTextMap[status],
        user: get('SDLUNAME') || get('CREATOR') || get('USER') || '',
        startTime: fmtDateTime(startDate, startTime),
        endTime: fmtDateTime(endDate, endTime),
        duration: get('DURATION') || '',
        steps: parseInt(get('STEPCOUNT') || '0', 10),
      });
    }

    return jobs.slice(0, 50);
  }

  // ─── OData ───────────────────────────────────────────────────────────────────

  async getODataMetadata(credentials: SapCredentials, serviceName: string): Promise<SapODataMetadata> {
    const key = `odata:${credentials.host}:${credentials.client}:${serviceName}`;
    const cached = this.fromCache<SapODataMetadata>(key);
    if (cached) return cached;

    const url =
      `http://${credentials.host}/sap/opu/odata/sap/${serviceName}/$metadata` +
      `?sap-client=${credentials.client}`;

    const response = await axios.get(url, {
      auth: { username: credentials.username, password: credentials.password },
      timeout: 10_000,
      headers: { Accept: 'application/xml' },
    });

    const xml = response.data as string;
    const metadata = this.parseODataMetadata(serviceName, xml);
    this.toCache(key, metadata);
    return metadata;
  }

  private parseODataMetadata(serviceName: string, xml: string): SapODataMetadata {
    const entityTypes: string[] = [];
    const functionImports: string[] = [];
    const entityTypeProps = new Map<string, SapEntityTypeProperty[]>();

    const etBlockRegex = /<EntityType[^>]+Name="([^"]+)"[^>]*>([\s\S]*?)<\/EntityType>/g;
    let etBlock: RegExpExecArray | null;
    while ((etBlock = etBlockRegex.exec(xml)) !== null) {
      const etName = etBlock[1];
      entityTypes.push(etName);
      const props: SapEntityTypeProperty[] = [];
      const propRegex = /<Property[^>]+Name="([^"]+)"[^>]+Type="([^"]+)"([^>]*)>/g;
      let pm: RegExpExecArray | null;
      while ((pm = propRegex.exec(etBlock[2])) !== null) {
        props.push({ name: pm[1], type: pm[2].replace('Edm.', ''), nullable: !pm[3].includes('Nullable="false"') });
      }
      entityTypeProps.set(etName, props);
    }

    const entitySets: SapEntitySetDetail[] = [];
    const esRegex = /<EntitySet([^>]+)>/g;
    let m: RegExpExecArray | null;
    while ((m = esRegex.exec(xml)) !== null) {
      const attrs = m[1];
      const nameMatch = attrs.match(/Name="([^"]+)"/);
      const typeMatch = attrs.match(/EntityType="([^"]+)"/);
      if (!nameMatch || !typeMatch) continue;
      const etShort = typeMatch[1].split('.').pop() ?? typeMatch[1];
      entitySets.push({
        name: nameMatch[1],
        entityType: etShort,
        creatable: !attrs.includes('sap:creatable="false"'),
        updatable: !attrs.includes('sap:updatable="false"'),
        deletable: !attrs.includes('sap:deletable="false"'),
        searchable: attrs.includes('sap:searchable="true"'),
        properties: entityTypeProps.get(etShort) ?? [],
      });
    }

    const fiRegex = /<FunctionImport[^>]+Name="([^"]+)"/g;
    while ((m = fiRegex.exec(xml)) !== null) functionImports.push(m[1]);

    return { serviceName, entitySets, entityTypes, functionImports };
  }

  extractODataServiceNames(text: string): string[] {
    const hasODataContext = /odata|EntitySet|SEGW|\$metadata|сервис|service/i.test(text);
    if (!hasODataContext) return [];
    const matches = text.match(/\b[ZY][A-Z0-9_]{2,29}\b/g) ?? [];
    return [...new Set(matches)].slice(0, 3);
  }

  extractEntitySetNames(text: string): string[] {
    const matches: string[] = [];
    const setMatches = text.match(/\b[a-zA-Z]\w*[Ss]et\b/g) ?? [];
    matches.push(...setMatches);
    const explicitRegex = /[Ee]ntity\s+[Ss]et\s+["']?(\w+)["']?/g;
    let em: RegExpExecArray | null;
    while ((em = explicitRegex.exec(text)) !== null) matches.push(em[1]);
    return [...new Set(matches)].slice(0, 5);
  }

  async testConnection(credentials: SapCredentials): Promise<{ ok: boolean; message: string }> {
    try {
      await this.callRfc(credentials, 'RFC_PING');
      return { ok: true, message: 'Подключение установлено' };
    } catch (error) {
      return { ok: false, message: `Ошибка: ${error.message}` };
    }
  }

  async getSystemInfo(credentials: SapCredentials): Promise<SapSystemInfo> {
    const key = `sys:${credentials.host}:${credentials.client}`;
    const cached = this.fromCache<SapSystemInfo>(key);
    if (cached) return cached;
    const xml = await this.callRfc(credentials, 'RFC_SYSTEM_INFO');
    const info: SapSystemInfo = {
      sysId: this.extractXmlValue(xml, 'RFCSYSID'),
      release: this.extractXmlValue(xml, 'RFCSAPRL'),
      host: this.extractXmlValue(xml, 'RFCHOST'),
      dbSystem: this.extractXmlValue(xml, 'RFCDBSYS'),
      opsys: this.extractXmlValue(xml, 'RFCOPSYS'),
    };
    this.toCache(key, info);
    return info;
  }

  async getTableFields(credentials: SapCredentials, tableName: string): Promise<SapTableField[]> {
    const key = `fields:${credentials.host}:${credentials.client}:${tableName}`;
    const cached = this.fromCache<SapTableField[]>(key);
    if (cached) return cached;
    const xml = await this.callRfc(credentials, 'DDIF_FIELDINFO_GET', { TABNAME: tableName, LANGU: 'R' });
    const fields = this.parseTableFields(xml);
    this.toCache(key, fields);
    return fields;
  }

  private parseTableFields(xml: string): SapTableField[] {
    const fields: SapTableField[] = [];
    const itemRegex = /<item>([\s\S]*?)<\/item>/g;
    let match: RegExpExecArray | null;
    while ((match = itemRegex.exec(xml)) !== null) {
      const item = match[1];
      const fieldName = this.extractXmlValue(item, 'FIELDNAME');
      if (!fieldName) continue;
      fields.push({
        fieldName,
        fieldText: this.extractXmlValue(item, 'FIELDTEXT'),
        dataType: this.extractXmlValue(item, 'DATATYPE'),
        length: parseInt(this.extractXmlValue(item, 'LENG') || '0', 10),
        domName: this.extractXmlValue(item, 'DOMNAME'),
      });
    }
    return fields;
  }

  extractTableNames(text: string): string[] {
    const EXCLUDE = new Set([
      'ABAP', 'SELECT', 'FROM', 'WHERE', 'INTO', 'TABLE', 'JOIN', 'INNER', 'LEFT', 'RIGHT',
      'OUTER', 'AND', 'OR', 'NOT', 'NULL', 'TRUE', 'FALSE', 'SAP', 'RFC', 'BAPI', 'LOOP',
      'ENDLOOP', 'IF', 'ENDIF', 'ELSE', 'DATA', 'TYPE', 'LIKE', 'VALUE', 'INITIAL', 'MOVE',
      'WRITE', 'READ', 'DELETE', 'INSERT', 'UPDATE', 'MODIFY', 'COMMIT', 'ROLLBACK', 'CALL',
      'FUNCTION', 'PERFORM', 'FORM', 'ENDFORM', 'CLASS', 'METHOD', 'ENDCLASS',
    ]);
    const matches = text.match(/\b[A-Z][A-Z0-9_]{1,29}\b/g) ?? [];
    return [...new Set(matches.filter(m => !EXCLUDE.has(m)))].slice(0, 5);
  }

  async buildContext(credentials: SapCredentials, userPrompt: string): Promise<string> {
    const parts: string[] = [];

    try {
      const sys = await this.getSystemInfo(credentials);
      parts.push(
        `## Информация о SAP системе\n` +
        `- System ID: ${sys.sysId}\n- Версия: ${sys.release}\n- СУБД: ${sys.dbSystem}\n- ОС: ${sys.opsys}`,
      );
    } catch (err: any) {
      parts.push(`## SAP система\nОшибка получения системной информации: ${err.message}`);
    }

    const serviceNames = this.extractODataServiceNames(userPrompt);
    const mentionedEntitySets = this.extractEntitySetNames(userPrompt);

    if (serviceNames.length > 0) {
      const serviceBlocks: string[] = [];
      for (const name of serviceNames) {
        try {
          const meta = await this.getODataMetadata(credentials, name);
          const esLines = meta.entitySets.map(es => {
            const crudOps: string[] = ['Чтение (GET_ENTITY)'];
            if (es.searchable) crudOps.unshift('Поиск (GET_ENTITYSET)');
            if (es.creatable) crudOps.push('Создание (CREATE_ENTITY)');
            if (es.updatable) crudOps.push('Изменение (UPDATE_ENTITY)');
            if (es.deletable) crudOps.push('Удаление (DELETE_ENTITY)');
            let line = `  - **${es.name}** (EntityType: ${es.entityType}) | Методы: ${crudOps.join(', ')}`;
            const isMentioned = mentionedEntitySets.some(esn => esn.toLowerCase() === es.name.toLowerCase());
            if (isMentioned && es.properties.length > 0) {
              const propList = es.properties.slice(0, 20).map(p => `${p.name}:${p.type}${p.nullable ? '' : '(req)'}`).join(', ');
              line += `\n    Поля EntityType ${es.entityType} (${es.properties.length} шт.): ${propList}`;
              if (es.properties.length > 20) line += ` ... +${es.properties.length - 20}`;
            }
            return line;
          });
          const fiList = meta.functionImports.length > 0
            ? `\n\nFunctionImports:\n${meta.functionImports.map(f => `  - ${f}`).join('\n')}`
            : '';
          const foundNames = new Set(meta.entitySets.map(es => es.name.toLowerCase()));
          const notFoundSets = mentionedEntitySets.filter(esn => !foundNames.has(esn.toLowerCase()));
          const notFoundNote = notFoundSets.length > 0
            ? `\n\n⚠️ Entity Set(ы) не найдены в сервисе ${name}: ${notFoundSets.join(', ')}`
            : '';
          serviceBlocks.push(
            `### OData сервис ${name}\nEntitySets (${meta.entitySets.length}):\n${esLines.join('\n')}` +
            fiList + notFoundNote,
          );
        } catch (err: any) {
          let errMsg = err.message;
          if (err.response?.status === 404) errMsg = '404 Не найдено';
          else if (err.response?.status === 401 || err.response?.status === 403) errMsg = `${err.response.status} Ошибка авторизации`;
          serviceBlocks.push(`### OData сервис ${name}\n❌ Ошибка: ${errMsg}`);
        }
      }
      if (serviceBlocks.length > 0) parts.push(`## OData сервисы\n${serviceBlocks.join('\n\n')}`);
    }

    const tableNames = this.extractTableNames(userPrompt).filter(n => !serviceNames.includes(n));
    if (tableNames.length > 0) {
      const tableBlocks: string[] = [];
      for (const name of tableNames.slice(0, 3)) {
        try {
          const fields = await this.getTableFields(credentials, name);
          if (fields.length === 0) continue;
          const fieldLines = fields.slice(0, 30)
            .map(f => `  - ${f.fieldName} (${f.dataType}${f.length > 0 ? '/' + f.length : ''})${f.fieldText ? ': ' + f.fieldText : ''}`)
            .join('\n');
          tableBlocks.push(`### Таблица ${name}\n${fieldLines}`);
        } catch { /* игнорируем */ }
      }
      if (tableBlocks.length > 0) parts.push(`## Метаданные таблиц\n${tableBlocks.join('\n\n')}`);
    }

    return parts.join('\n\n');
  }
}