import { Injectable } from '@nestjs/common';
import axios from 'axios';
import { SapCredentials } from './sap-soap.service';

export interface TransportRequestInfo {
  number: string;
  description: string;
  owner: string;
  status: string;
  category: string;
  target: string;
}

export interface UnitTestResult {
  status: 'passed' | 'failed' | 'error';
  totalTests: number;
  passedTests: number;
  failedTests: number;
  errorTests: number;
  duration: number;
  testClasses: UnitTestClass[];
}

export interface UnitTestClass {
  name: string;
  status: 'passed' | 'failed' | 'error';
  methods: UnitTestMethod[];
}

export interface UnitTestMethod {
  name: string;
  status: 'passed' | 'failed' | 'error';
  message?: string;
  duration: number;
}

export interface WhereUsedEntry {
  objectName: string;
  objectType: string;
  objectTypeDesc: string;
  line: number;
  snippet: string;
  uri: string;
}

@Injectable()
export class SapAdtService {
  private readonly cache = new Map<string, { data: any; expiry: number }>();
  private readonly TTL_MS = 2 * 60 * 1000;

  private fromCache<T>(key: string): T | null {
    const entry = this.cache.get(key);
    if (entry && entry.expiry > Date.now()) return entry.data as T;
    this.cache.delete(key);
    return null;
  }

  private toCache(key: string, data: any): void {
    this.cache.set(key, { data, expiry: Date.now() + this.TTL_MS });
  }

  private authHeaders(credentials: SapCredentials): Record<string, string> {
    const encoded = Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64');
    return { Authorization: `Basic ${encoded}`, 'sap-client': credentials.client };
  }

  private baseUrl(credentials: SapCredentials): string {
    return `http://${credentials.host}`;
  }

  private parseCookies(setCookieHeaders: string[]): string[] {
    return setCookieHeaders.map(header => header.split(';')[0].trim());
  }

  private mergeCookies(base: string[], incoming: string[]): string[] {
    const map = new Map<string, string>();
    [...base, ...incoming].forEach(c => {
      const parts = c.split('=');
      const key = parts[0];
      const val = parts.slice(1).join('=');
      if (key) map.set(key.trim(), val.trim());
    });
    return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`);
  }

  // ─── CSRF ────────────────────────────────────────────────────────────────────

  private csrfCache = new Map<string, { token: string; cookies: string[]; expiry: number }>();

  private async fetchCsrfToken(credentials: SapCredentials): Promise<{ token: string; cookies: string[] }> {
    const key = `${credentials.host}:${credentials.client}:${credentials.username}`;
    const cached = this.csrfCache.get(key);
    if (cached && cached.expiry > Date.now()) return { token: cached.token, cookies: cached.cookies };

    const res = await axios.get(`${this.baseUrl(credentials)}/sap/bc/adt/discovery`, {
      headers: { ...this.authHeaders(credentials), 'X-CSRF-Token': 'Fetch' },
      timeout: 15_000,
    });

    const token = res.headers['x-csrf-token'];
    const rawCookies = (res.headers['set-cookie'] || []) as string[];
    const cookies = this.parseCookies(rawCookies);
    if (!token) throw new Error('CSRF token не получен от SAP ADT');

    this.csrfCache.set(key, { token, cookies, expiry: Date.now() + 25 * 60 * 1000 });
    return { token, cookies };
  }

  // ─── ABAP Unit Tests ──────────────────────────────────────────────────────────

  /**
   * Запускает ABAP Unit тесты для указанного класса через ADT.
   * POST /sap/bc/adt/abapunit/testruns
   *
   * Используется двухэтапно:
   * 1. После writeObjectSource — автоматически для подтверждения что код не сломал тесты
   * 2. По явному запросу пользователя — "запусти тесты для ZCL_MY_CLASS"
   */
  async runUnitTests(
    credentials: SapCredentials,
    objectName: string,
    objectType: string = 'CLAS',
  ): Promise<UnitTestResult> {
    objectName = objectName.toUpperCase();

    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName}`,
      PROG: `/sap/bc/adt/programs/programs/${objectName}`,
    };
    const objectUri = uriMap[objectType.toUpperCase()] ?? `/sap/bc/adt/oo/classes/${objectName}`;

    const xmlBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<aunit:run xmlns:aunit="http://www.sap.com/adt/aunit">',
      '  <aunit:options>',
      '    <aunit:measurements type="none"/>',
      '    <aunit:scope ownTests="true" foreignTests="false"/>',
      '    <aunit:riskLevel harmless="true" dangerous="true" critical="true"/>',
      '    <aunit:duration short="true" medium="true" long="true"/>',
      '  </aunit:options>',
      '  <adtcore:objectSets xmlns:adtcore="http://www.sap.com/adt/core">',
      '    <adtcore:objectSet kind="inclusive">',
      '      <adtcore:adtObject adtcore:uri="' + objectUri + '"',
      '        adtcore:type="' + objectType.toUpperCase() + '"',
      '        adtcore:name="' + objectName + '"/>',
      '    </adtcore:objectSet>',
      '  </adtcore:objectSets>',
      '</aunit:run>',
    ].join('\n');

    const url = `${this.baseUrl(credentials)}/sap/bc/adt/abapunit/testruns`;

    let res: any;
    try {
      res = await axios.post(url, xmlBody, {
        headers: {
          ...this.authHeaders(credentials),
          'Content-Type': 'application/vnd.sap.adt.abapunit.testrun.config.v4+xml; charset=utf-8',
          Accept: 'application/vnd.sap.adt.abapunit.testrun.result.v1+xml, application/xml',
        },
        timeout: 120_000, // тесты могут выполняться долго
      });
    } catch (err: any) {
      // ADT AUnit может быть недоступен
      const status = err.response?.status;
      if (status === 404 || status === 400) {
        throw new Error('ABAP Unit тесты недоступны через ADT. Проверьте, включён ли сервис /sap/bc/adt/abapunit в SAP.');
      }
      throw new Error(`Ошибка запуска Unit тестов: ${err.message}`);
    }

    return this.parseUnitTestResult(res.data as string);
  }

  private parseUnitTestResult(xml: string): UnitTestResult {
    const testClasses: UnitTestClass[] = [];
    let totalTests = 0;
    let passedTests = 0;
    let failedTests = 0;
    let errorTests = 0;
    let totalDuration = 0;

    // Парсим классы тестов
    const classRegex = /<testClass[^>]+name="([^"]+)"[^>]*>([\s\S]*?)<\/testClass>/gi;
    let classMatch: RegExpExecArray | null;

    while ((classMatch = classRegex.exec(xml)) !== null) {
      const className = classMatch[1];
      const classContent = classMatch[2];
      const methods: UnitTestMethod[] = [];

      // Парсим методы внутри класса
      const methodRegex = /<testMethod[^>]+name="([^"]+)"[^>]*(?:executionTime="([^"]*)")?[^>]*>([\s\S]*?)<\/testMethod>/gi;
      let methodMatch: RegExpExecArray | null;

      while ((methodMatch = methodRegex.exec(classContent)) !== null) {
        const methodName = methodMatch[1];
        const duration = parseFloat(methodMatch[2] || '0');
        const methodContent = methodMatch[3];

        // Проверяем наличие ошибок/предупреждений
        const alertMatch = methodContent.match(/<alert[^>]+kind="([^"]+)"[^>]*>[\s\S]*?<title[^>]*>([^<]*)<\/title>/i);
        const hasError = /<alert[^>]+kind="(?:failedAssertion|error)"/i.test(methodContent);
        const hasCritical = /<alert[^>]+severity="(?:critical|error)"/i.test(methodContent);

        let status: 'passed' | 'failed' | 'error' = 'passed';
        let message: string | undefined;

        if (hasCritical || alertMatch?.[1] === 'error') {
          status = 'error';
          errorTests++;
          message = alertMatch?.[2];
        } else if (hasError || alertMatch?.[1] === 'failedAssertion') {
          status = 'failed';
          failedTests++;
          // Извлекаем текст ошибки
          const detailMatch = methodContent.match(/<details[^>]*>([\s\S]*?)<\/details>/i);
          const textMatch = methodContent.match(/<text[^>]*>([^<]+)<\/text>/i);
          message = detailMatch?.[1]?.replace(/<[^>]+>/g, ' ').trim() || textMatch?.[1] || alertMatch?.[2];
        } else {
          passedTests++;
        }

        totalTests++;
        totalDuration += duration;

        methods.push({ name: methodName, status, message, duration });
      }

      // Если методов нет — парсим по-другому (плоский формат без вложения)
      if (methods.length === 0) {
        const flatMethodRegex = /<testMethod[^>]+name="([^"]+)"[^>]*/gi;
        let flatMatch: RegExpExecArray | null;
        while ((flatMatch = flatMethodRegex.exec(classContent)) !== null) {
          const tag = flatMatch[0];
          const methodName = (tag.match(/name="([^"]+)"/i) ?? [])[1] ?? 'unknown';
          const durationStr = (tag.match(/executionTime="([^"]+)"/i) ?? [])[1] ?? '0';
          const hasAlert = classContent.includes('failedAssertion') || classContent.includes('error');
          const status: 'passed' | 'failed' | 'error' = hasAlert ? 'failed' : 'passed';
          if (status === 'passed') passedTests++; else failedTests++;
          totalTests++;
          methods.push({ name: methodName, status, duration: parseFloat(durationStr) });
        }
      }

      const classHasFailed = methods.some(m => m.status === 'failed');
      const classHasError = methods.some(m => m.status === 'error');
      const classStatus: 'passed' | 'failed' | 'error' =
        classHasError ? 'error' : classHasFailed ? 'failed' : 'passed';

      testClasses.push({ name: className, status: classStatus, methods });
    }

    // Если XML пустой — никаких тестов нет
    if (testClasses.length === 0 && !xml.includes('testClass')) {
      return {
        status: 'passed',
        totalTests: 0,
        passedTests: 0,
        failedTests: 0,
        errorTests: 0,
        duration: 0,
        testClasses: [],
      };
    }

    const overallStatus: 'passed' | 'failed' | 'error' =
      errorTests > 0 ? 'error' : failedTests > 0 ? 'failed' : 'passed';

    return {
      status: overallStatus,
      totalTests,
      passedTests,
      failedTests,
      errorTests,
      duration: Math.round(totalDuration * 1000) / 1000,
      testClasses,
    };
  }

  // ─── Where-Used ───────────────────────────────────────────────────────────────

  /**
   * Возвращает список объектов, использующих данный ABAP-объект.
   * GET /sap/bc/adt/where-used/list?adtObject={URI}&maxResults=50
   *
   * Вызывается автоматически перед показом diff-модала если abapEnabled=true,
   * чтобы AI и пользователь понимали масштаб изменений.
   */
  async getWhereUsed(
    credentials: SapCredentials,
    objectName: string,
    objectType: string = 'CLAS',
    maxResults: number = 30,
  ): Promise<WhereUsedEntry[]> {
    objectName = objectName.toUpperCase();

    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName}`,
      PROG: `/sap/bc/adt/programs/programs/${objectName}`,
      FUGR: `/sap/bc/adt/functions/groups/${objectName}`,
      INTF: `/sap/bc/adt/oo/interfaces/${objectName}`,
      DDLS: `/sap/bc/adt/ddic/ddl/sources/${objectName}`,
    };
    const objectUri = encodeURIComponent(
      uriMap[objectType.toUpperCase()] ?? `/sap/bc/adt/oo/classes/${objectName}`,
    );

    const key = `whereused:${credentials.host}:${objectName}:${objectType}`;
    const cached = this.fromCache<WhereUsedEntry[]>(key);
    if (cached) return cached;

    const url =
      `${this.baseUrl(credentials)}/sap/bc/adt/where-used/list` +
      `?adtObject=${objectUri}&maxResults=${maxResults}`;

    let res: any;
    try {
      res = await axios.get(url, {
        headers: {
          ...this.authHeaders(credentials),
          Accept: 'application/vnd.sap.adt.where-used.list.v1+xml, application/xml',
        },
        timeout: 30_000,
      });
    } catch (err: any) {
      const status = err.response?.status;
      if (status === 404) {
        // Where-used недоступен на данной версии SAP — возвращаем пустой список
        console.warn(`⚠️ Where-used API недоступен для ${objectName}`);
        return [];
      }
      throw new Error(`Ошибка получения where-used для ${objectName}: ${err.message}`);
    }

    const entries = this.parseWhereUsedResponse(res.data as string);
    this.toCache(key, entries);
    return entries;
  }

  private parseWhereUsedResponse(xml: string): WhereUsedEntry[] {
    const entries: WhereUsedEntry[] = [];

    // Формат ADT where-used: <adtcore:objectReference adtcore:name="..." adtcore:type="..." adtcore:uri="...">
    const refRegex = /<(?:wul:|adtcore:)?objectReference([^>]+)>/gi;
    let m: RegExpExecArray | null;

    while ((m = refRegex.exec(xml)) !== null) {
      const attrs = m[1];
      const name = (attrs.match(/adtcore:name="([^"]+)"/i) ?? [])[1] ?? '';
      const type = (attrs.match(/adtcore:type="([^"]+)"/i) ?? [])[1] ?? '';
      const typeDesc = (attrs.match(/adtcore:typeDescription="([^"]+)"/i) ?? [])[1] ?? type;
      const uri = (attrs.match(/adtcore:uri="([^"]+)"/i) ?? [])[1] ?? '';
      const lineStr = (attrs.match(/adtcore:line="(\d+)"/i) ?? [])[1] ?? '0';

      if (!name || entries.some(e => e.objectName === name && e.objectType === type)) continue;

      entries.push({
        objectName: name,
        objectType: type,
        objectTypeDesc: typeDesc,
        line: parseInt(lineStr, 10),
        snippet: '',
        uri,
      });
    }

    // Альтернативный формат: <entry> или <item> с вложенными тегами
    if (entries.length === 0) {
      const itemRegex = /<(?:entry|item|wul:usage)[^>]*>([\s\S]*?)<\/(?:entry|item|wul:usage)>/gi;
      while ((m = itemRegex.exec(xml)) !== null) {
        const inner = m[1];
        const name = (inner.match(/adtcore:name="?([^">\s]+)/i) ?? [])[1] ?? '';
        const type = (inner.match(/adtcore:type="?([^">\s]+)/i) ?? [])[1] ?? '';
        const typeDesc = (inner.match(/adtcore:typeDescription="([^"]+)"/i) ?? [])[1] ?? type;
        const uri = (inner.match(/adtcore:uri="([^"]+)"/i) ?? [])[1] ?? '';
        const lineStr = (inner.match(/adtcore:line="(\d+)"/i) ?? [])[1] ?? '0';
        const snippet = inner.match(/<(?:adtcore:)?snippet[^>]*>([^<]+)/i)?.[1] ?? '';

        if (!name) continue;
        entries.push({
          objectName: name,
          objectType: type,
          objectTypeDesc: typeDesc,
          line: parseInt(lineStr, 10),
          snippet,
          uri,
        });
      }
    }

    return entries;
  }

  // ─── Transport Requests (CTS) ─────────────────────────────────────────────

  async getTransportRequest(
    credentials: SapCredentials,
    requestNumber: string,
  ): Promise<TransportRequestInfo> {
    const key = `cts:${credentials.host}:${requestNumber}`;
    const cached = this.fromCache<TransportRequestInfo>(key);
    if (cached) return cached;

    const url = `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests/${requestNumber.toUpperCase()}`;
    const res = await axios.get(url, {
      headers: { ...this.authHeaders(credentials), Accept: 'application/xml' },
      timeout: 15_000,
    });

    const xml = res.data as string;
    const info = this.parseTransportRequestXml(requestNumber.toUpperCase(), xml);
    this.toCache(key, info);
    return info;
  }

  async getUserTransportRequests(credentials: SapCredentials): Promise<TransportRequestInfo[]> {
    const key = `cts:user:${credentials.host}:${credentials.username}`;
    const cached = this.fromCache<TransportRequestInfo[]>(key);
    if (cached) return cached;

    const url =
      `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests` +
      `?user=${encodeURIComponent(credentials.username.toUpperCase())}&type=K`;
    const res = await axios.get(url, {
      headers: {
        ...this.authHeaders(credentials),
        Accept: 'application/vnd.sap.adt.transportorganizertree.v1+xml, application/xml',
      },
      timeout: 15_000,
    });

    const xml = res.data as string;
    const requests = this.parseTransportRequestListXml(xml);
    this.toCache(key, requests);
    return requests;
  }

  async createTransportRequest(
    credentials: SapCredentials,
    description: string,
    target?: string,
  ): Promise<string> {
    const { token: csrfToken } = await this.fetchCsrfToken(credentials);
    const xmlBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<cts:abapTransportRequest xmlns:cts="http://www.sap.com/cts/adt/tp" cts:category="K">',
      `  <adtcore:description xmlns:adtcore="http://www.sap.com/adt/core">${this.escapeXml(description)}</adtcore:description>`,
      target ? `  <cts:target>${this.escapeXml(target)}</cts:target>` : '',
      '</cts:abapTransportRequest>',
    ].filter(Boolean).join('\n');

    const url = `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests`;
    const res = await axios.post(url, xmlBody, {
      headers: {
        ...this.authHeaders(credentials),
        'Content-Type': 'application/vnd.sap.adt.cts.abaptransportrequest.request+xml; charset=utf-8',
        'X-CSRF-Token': csrfToken,
      },
      timeout: 15_000,
    });

    const location = res.headers['location'] as string | undefined;
    if (location) {
      const match = location.match(/([A-Z0-9]{3}K\d+)$/i);
      if (match) return match[1].toUpperCase();
    }
    const xmlRes = res.data as string;
    const match = xmlRes.match(/Number="([A-Z0-9]{3}K\d+)"/i);
    if (match) return match[1].toUpperCase();
    throw new Error('Не удалось получить номер созданного транспортного запроса');
  }

  async includeObjectInTransport(
    credentials: SapCredentials,
    requestNumber: string,
    objectName: string,
    objectType: string,
  ): Promise<void> {
    const { token: csrfToken, cookies } = await this.fetchCsrfToken(credentials);
    const taskNumber = await this.getOrCreateTask(credentials, requestNumber, csrfToken);

    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName.toUpperCase()}`,
      CLAS_TEST: `/sap/bc/adt/oo/classes/${objectName.toUpperCase()}/includes/testclasses`,
      PROG: `/sap/bc/adt/programs/programs/${objectName.toUpperCase()}`,
      FUGR: `/sap/bc/adt/functions/groups/${objectName.toUpperCase()}`,
      INTF: `/sap/bc/adt/oo/interfaces/${objectName.toUpperCase()}`,
    };
    const objectUri = uriMap[objectType.toUpperCase()] ?? `/sap/bc/adt/oo/classes/${objectName.toUpperCase()}`;
    const transportType = objectType.toUpperCase() === 'CLAS_TEST' ? 'CLAS/OC' : objectType.toUpperCase();

    const xmlBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">',
      `  <adtcore:objectReference adtcore:uri="${objectUri}"`,
      `    adtcore:type="${transportType}"`,
      `    adtcore:name="${objectName.toUpperCase()}"/>`,
      '</adtcore:objectReferences>',
    ].join('\n');

    const url =
      `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests` +
      `/${requestNumber}/tasks/${taskNumber}/abapobjects`;

    await axios.post(url, xmlBody, {
      headers: {
        ...this.authHeaders(credentials),
        'Content-Type': 'application/vnd.sap.adt.cts.abapobjects.request+xml; charset=utf-8',
        'X-CSRF-Token': csrfToken,
        ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      },
      timeout: 15_000,
    });

    this.cache.delete(`cts:${credentials.host}:${requestNumber}`);
    this.cache.delete(`cts:user:${credentials.host}:${credentials.username}`);
  }

  private async getOrCreateTask(
    credentials: SapCredentials,
    requestNumber: string,
    csrfToken: string,
  ): Promise<string> {
    try {
      const taskMatch = requestNumber.match(/^([A-Z0-9]{3})K(\d+)$/i);
      if (taskMatch) {
        const taskXml = await this.fetchTransportTasks(credentials, requestNumber);
        const taskNumber = this.parseFirstTaskNumber(taskXml, credentials.username);
        if (taskNumber) return taskNumber;
      }
    } catch { /* продолжаем */ }
    return this.createTransportTask(credentials, requestNumber, csrfToken);
  }

  private async fetchTransportTasks(credentials: SapCredentials, requestNumber: string): Promise<string> {
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests/${requestNumber}`;
    const res = await axios.get(url, {
      headers: { ...this.authHeaders(credentials), Accept: 'application/xml' },
      timeout: 15_000,
    });
    return res.data as string;
  }

  private parseFirstTaskNumber(xml: string, username: string): string | null {
    const taskRegex = /<cts:task[^>]+Number="([^"]+)"[^>]*Owner="([^"]+)"/gi;
    let m: RegExpExecArray | null;
    while ((m = taskRegex.exec(xml)) !== null) {
      if (m[2].toUpperCase() === username.toUpperCase()) return m[1];
    }
    const first = xml.match(/cts:task[^>]+Number="([^"]+)"/i);
    return first ? first[1] : null;
  }

  private async createTransportTask(
    credentials: SapCredentials,
    requestNumber: string,
    csrfToken: string,
  ): Promise<string> {
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/cts/transportrequests/${requestNumber}/tasks`;
    const res = await axios.post(url, '', {
      headers: { ...this.authHeaders(credentials), 'X-CSRF-Token': csrfToken },
      timeout: 15_000,
    });
    const location = res.headers['location'] as string | undefined;
    if (location) {
      const match = location.match(/([A-Z0-9]{3}[KW]\d+)$/i);
      if (match) return match[1].toUpperCase();
    }
    throw new Error('Не удалось создать задачу в транспортном запросе');
  }

  private escapeXml(str: string): string {
    return str
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  private parseTransportRequestXml(number: string, xml: string): TransportRequestInfo {
    const attr = (name: string) => { const m = xml.match(new RegExp(`${name}="([^"]*)"`, 'i')); return m ? m[1] : ''; };
    const tag = (name: string) => { const m = xml.match(new RegExp(`<[^>]*:?${name}[^>]*>([^<]*)<`, 'i')); return m ? m[1].trim() : ''; };
    return {
      number,
      description: tag('description') || attr('Description'),
      owner: attr('Owner') || attr('owner'),
      status: attr('Status') || attr('status'),
      category: attr('Category') || attr('category') || 'K',
      target: attr('Target') || attr('target'),
    };
  }

  private parseTransportRequestListXml(xml: string): TransportRequestInfo[] {
    const results: TransportRequestInfo[] = [];
    const tagRegex = /<[^>]+>/g;
    let m: RegExpExecArray | null;
    while ((m = tagRegex.exec(xml)) !== null) {
      const tag = m[0];
      const numMatch = tag.match(/(?:Number|name)="([A-Z0-9]{3}[KW]\d+)"/i);
      if (!numMatch) continue;
      const number = numMatch[1].toUpperCase();
      if (results.some(r => r.number === number)) continue;
      results.push({
        number,
        description: (tag.match(/(?:Description|desc)="([^"]*)"/i) ?? [])[1] ?? '',
        owner: (tag.match(/(?:Owner|user)="([^"]*)"/i) ?? [])[1] ?? '',
        status: (tag.match(/(?:Status|state)="([^"]*)"/i) ?? [])[1] ?? '',
        category: (tag.match(/(?:Category|type)="([^"]*)"/i) ?? [])[1] ?? 'K',
        target: (tag.match(/(?:Target|target)="([^"]*)"/i) ?? [])[1] ?? '',
      });
    }
    return results;
  }

  // ─── ABAP Source Read/Write ───────────────────────────────────────────────

  async readClassSource(credentials: SapCredentials, className: string): Promise<string> {
    const key = `clas:${credentials.host}:${credentials.client}:${className.toUpperCase()}`;
    const cached = this.fromCache<string>(key);
    if (cached) return cached;
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/oo/classes/${className.toUpperCase()}/source/main`;
    const res = await axios.get(url, { headers: { ...this.authHeaders(credentials), Accept: 'text/plain' }, timeout: 30_000 });
    this.toCache(key, res.data);
    return res.data as string;
  }

  async readProgramSource(credentials: SapCredentials, programName: string): Promise<string> {
    const key = `prog:${credentials.host}:${credentials.client}:${programName.toUpperCase()}`;
    const cached = this.fromCache<string>(key);
    if (cached) return cached;
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/programs/programs/${programName.toUpperCase()}/source/main`;
    const res = await axios.get(url, { headers: { ...this.authHeaders(credentials), Accept: 'text/plain' }, timeout: 30_000 });
    this.toCache(key, res.data);
    return res.data as string;
  }

  async readFunctionModuleSource(credentials: SapCredentials, fgName: string, fmName: string): Promise<string> {
    const key = `fm:${credentials.host}:${credentials.client}:${fgName}:${fmName}`;
    const cached = this.fromCache<string>(key);
    if (cached) return cached;
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/functions/groups/${fgName.toUpperCase()}/fmodules/${fmName.toUpperCase()}/source/main`;
    const res = await axios.get(url, { headers: { ...this.authHeaders(credentials), Accept: 'text/plain' }, timeout: 30_000 });
    this.toCache(key, res.data);
    return res.data as string;
  }

  // ─── Блокировки ──────────────────────────────────────────────────────────────

  private async lockObject(
    credentials: SapCredentials, objectUri: string,
    csrfToken: string, baseCookies: string[],
  ): Promise<{ handle: string; cookies: string[] }> {
    const url = `${this.baseUrl(credentials)}${objectUri}?_action=LOCK&accessMode=MODIFY`;
    const res = await axios.post(url, null, {
      headers: {
        ...this.authHeaders(credentials),
        'X-CSRF-Token': csrfToken, 'X-sap-adt-sessiontype': 'stateful',
        Accept: 'application/vnd.sap.as+xml, application/vnd.sap.asx+xml, application/xml',
        ...(baseCookies.length ? { Cookie: baseCookies.join('; ') } : {}),
      },
      timeout: 15_000,
    });
    const xml = res.data as string;
    const match = xml.match(/<LOCK_HANDLE>([^<]+)<\/LOCK_HANDLE>/i);
    if (!match) throw new Error('Не удалось извлечь lockHandle из XML-ответа SAP');
    const rawNewCookies = (res.headers['set-cookie'] || []) as string[];
    const mergedCookies = this.mergeCookies(baseCookies, this.parseCookies(rawNewCookies));
    return { handle: match[1], cookies: mergedCookies };
  }

  private async unlockObject(
    credentials: SapCredentials, objectUri: string,
    lockHandle: string, csrfToken: string, sessionCookies: string[],
  ): Promise<void> {
    const url = `${this.baseUrl(credentials)}${objectUri}?_action=UNLOCK&lockHandle=${encodeURIComponent(lockHandle)}`;
    await axios.post(url, null, {
      headers: {
        ...this.authHeaders(credentials),
        'X-CSRF-Token': csrfToken, 'X-sap-adt-sessiontype': 'stateful',
        Accept: 'application/vnd.sap.as+xml, application/vnd.sap.asx+xml, application/xml',
        ...(sessionCookies.length ? { Cookie: sessionCookies.join('; ') } : {}),
      },
      timeout: 15_000,
    });
  }

  // ─── Syntax Check ─────────────────────────────────────────────────────────

  async checkObjectSyntax(
    credentials: SapCredentials,
    objectName: string, objectType: string, source: string,
  ): Promise<{ severity: 'error' | 'warning' | 'info'; line: number; message: string }[]> {
    objectName = objectName.toUpperCase();
    objectType = objectType.toUpperCase();
    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName}`,
      CLAS_TEST: `/sap/bc/adt/oo/classes/${objectName}/includes/testclasses`,
      PROG: `/sap/bc/adt/programs/programs/${objectName}`,
      INTF: `/sap/bc/adt/oo/interfaces/${objectName}`,
    };
    const objectUri = uriMap[objectType] ?? `/sap/bc/adt/oo/classes/${objectName}`;
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/checkruns?reporters=abapCheckRun`;
    const xmlBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<checkObjects xmlns="http://www.sap.com/adt/checkrun">',
      `  <checkObject adtcore:uri="${objectUri}" xmlns:adtcore="http://www.sap.com/adt/core"/>`,
      '</checkObjects>',
    ].join('\n');
    let res: any;
    try {
      res = await axios.post(url, xmlBody, {
        headers: {
          ...this.authHeaders(credentials),
          'Content-Type': 'application/vnd.sap.adt.checkobjects+xml; charset=utf-8',
          Accept: 'application/vnd.sap.adt.checkmessages+xml, application/xml',
        },
        timeout: 30_000,
      });
    } catch (err: any) {
      console.warn('⚠️ ADT checkrun недоступен:', err.message);
      return [];
    }
    return this.parseCheckRunResponse(res.data as string);
  }

  private parseCheckRunResponse(xml: string): { severity: 'error' | 'warning' | 'info'; line: number; message: string }[] {
    const results: { severity: 'error' | 'warning' | 'info'; line: number; message: string }[] = [];
    const msgRegex = /<checkMessage[^>]+>/gi;
    let m: RegExpExecArray | null;
    while ((m = msgRegex.exec(xml)) !== null) {
      const tag = m[0];
      const severityRaw = (tag.match(/severity="([^"]+)"/i) ?? [])[1]?.toLowerCase() ?? 'info';
      const severity: 'error' | 'warning' | 'info' = severityRaw === 'error' ? 'error' : severityRaw === 'warning' ? 'warning' : 'info';
      const line = parseInt((tag.match(/line="(\d+)"/i) ?? [])[1] ?? '0', 10);
      const message = (tag.match(/shortText="([^"]+)"/i) ?? [])[1] || (tag.match(/text="([^"]+)"/i) ?? [])[1] || 'Неизвестная ошибка';
      results.push({ severity, line, message });
    }
    const stateRegex = /<adtcore:objectReferenceActivationState[^>]+adtcore:state="inactive"[^>]*>([\s\S]*?)<\/adtcore:objectReferenceActivationState>/gi;
    while ((m = stateRegex.exec(xml)) !== null) {
      const inner = m[1];
      const shortText = (inner.match(/<msg:shortText[^>]*>([^<]+)<\/msg:shortText>/i) ?? [])[1];
      const longText = (inner.match(/<msg:longText[^>]*>([\s\S]*?)<\/msg:longText>/i) ?? [])[1]?.replace(/<[^>]+>/g, ' ').trim();
      if (shortText || longText) results.push({ severity: 'error', line: 0, message: shortText || longText || 'Ошибка активации' });
    }
    return results;
  }

  private assertActivationSuccess(xml: string, objectName: string): void {
    if (!xml || typeof xml !== 'string') return;
    const inactiveMatch = xml.match(/adtcore:objectReferenceActivationState[^>]+adtcore:state="inactive"/i);
    const hasErrorMessages = /<checkMessage[^>]+severity="error"/i.test(xml) || /<adtcore:shortText[^>]*>[^<]+<\/adtcore:shortText>/i.test(xml);
    if (!inactiveMatch && !hasErrorMessages) return;
    const messages: string[] = [];
    const checkMsgRegex = /<checkMessage[^>]+severity="error"[^>]*>/gi;
    let m: RegExpExecArray | null;
    while ((m = checkMsgRegex.exec(xml)) !== null) {
      const tag = m[0];
      const line = (tag.match(/line="(\d+)"/i) ?? [])[1];
      const text = (tag.match(/shortText="([^"]+)"/i) ?? [])[1] || (tag.match(/text="([^"]+)"/i) ?? [])[1];
      if (text) messages.push(line ? `Строка ${line}: ${text}` : text);
    }
    const stateRegex = /<adtcore:objectReferenceActivationState[^>]+>([\s\S]*?)<\/adtcore:objectReferenceActivationState>/gi;
    while ((m = stateRegex.exec(xml)) !== null) {
      const inner = m[1];
      const shortText = (inner.match(/<(?:msg:|adtcore:)?shortText[^>]*>([^<]+)<\/(?:msg:|adtcore:)?shortText>/i) ?? [])[1];
      const longText = (inner.match(/<(?:msg:)?longText[^>]*>([\s\S]*?)<\/(?:msg:)?longText>/i) ?? [])[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (shortText) messages.push(shortText);
      else if (longText) messages.push(longText);
    }
    const detail = messages.length > 0 ? messages.join('; ') : 'Объект остался неактивным';
    throw new Error(`Активация ${objectName.toUpperCase()} не применена: ${detail}`);
  }

  // ─── Write Object Source ─────────────────────────────────────────────────────

  async writeObjectSource(
    credentials: SapCredentials,
    objectName: string, objectType: string, source: string,
    transportRequest?: string,
  ): Promise<{ transportRequest: string }> {
    let { token: csrfToken, cookies: baseCookies } = await this.fetchCsrfToken(credentials);
    let trNumber = transportRequest || await this.resolveTransportRequest(credentials);
    let taskNumber = trNumber;

    objectName = objectName.toUpperCase();
    objectType = objectType.toUpperCase();

    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName}`,
      CLAS_TEST: `/sap/bc/adt/oo/classes/${objectName}/includes/testclasses`,
      PROG: `/sap/bc/adt/programs/programs/${objectName}`,
      INTF: `/sap/bc/adt/oo/interfaces/${objectName}`,
      DDLS: `/sap/bc/adt/ddic/ddl/sources/${objectName}`,
    };
    const targetUri = uriMap[objectType];
    if (!targetUri) throw new Error(`Запись объектов типа ${objectType} пока не поддерживается.`);

    const baseUri = objectType === 'CLAS_TEST' ? uriMap['CLAS'] : targetUri;

    if (trNumber) {
      try {
        taskNumber = await this.getOrCreateTask(credentials, trNumber, csrfToken);
        await this.includeObjectInTransport(credentials, trNumber, objectName, objectType);
      } catch (e: any) {
        console.warn(`⚠️ Не удалось добавить ${objectName} (${objectType}) в запрос ${trNumber}: ${e.message}`);
      }
    }

    let lockHandle = '';
    let sessionCookies = baseCookies;
    try {
      const lockData = await this.lockObject(credentials, baseUri, csrfToken, baseCookies);
      lockHandle = lockData.handle;
      sessionCookies = lockData.cookies;
    } catch (e: any) {
      let msg = e.message;
      if (e.response?.data && typeof e.response.data === 'string') {
        const match = e.response.data.match(/<message[^>]*>([^<]+)<\/message>/i);
        if (match) msg = match[1];
      }
      throw new Error(`Объект заблокирован: ${msg}`);
    }

    try {
      const putHeaders = {
        ...this.authHeaders(credentials),
        'Content-Type': 'text/plain; charset=utf-8',
        'X-CSRF-Token': csrfToken,
        'X-sap-adt-sessiontype': 'stateful',
        'X-sap-cts-change-category': 'transportable',
        ...(taskNumber ? { 'X-sap-corr-number': taskNumber } : {}),
        ...(sessionCookies.length ? { Cookie: sessionCookies.join('; ') } : {}),
      };
      const putUrl =
        `${this.baseUrl(credentials)}${targetUri}/source/main` +
        `?lockHandle=${encodeURIComponent(lockHandle)}` +
        (taskNumber ? `&corrNr=${encodeURIComponent(taskNumber)}` : '');

      try {
        await axios.put(putUrl, source, { headers: putHeaders, timeout: 30_000 });
      } catch (putError: any) {
        const errData = putError.response?.data ? String(putError.response.data) : '';

        const isMissing = putError.response?.status === 404 ||
          (putError.response?.status === 400 && errData.includes('No suitable resource found'));

        if (isMissing) {
          // Для CLAS_TEST инклуд нужно создать через отдельный запрос к родительскому классу
          if (objectType === 'CLAS_TEST') {
            console.log(`⚠️ Тестовый инклуд для ${objectName} не существует, создаём...`);

            // Снимаем старую блокировку перед пересозданием
            if (lockHandle) {
              try {
                await this.unlockObject(credentials, baseUri, lockHandle, csrfToken, sessionCookies);
              } catch { /* игнорируем */ }
              lockHandle = '';
            }

            // Создаём тестовый инклуд через POST на родительский класс с параметром
            const createIncludeUrl =
              `${this.baseUrl(credentials)}/sap/bc/adt/oo/classes/${objectName}/includes/testclasses` +
              (taskNumber ? `?corrNr=${encodeURIComponent(taskNumber)}` : '');

            try {
              const createRes = await axios.post(createIncludeUrl, null, {
                headers: {
                  ...this.authHeaders(credentials),
                  'X-CSRF-Token': csrfToken,
                  'X-sap-adt-sessiontype': 'stateful',
                  'Content-Type': 'application/vnd.sap.adt.oo.classincludes+xml; charset=utf-8',
                  ...(sessionCookies.length ? { Cookie: sessionCookies.join('; ') } : {}),
                },
                timeout: 15_000,
                validateStatus: (s) => s < 500,
              });
              
              const rawCreateCookies = (createRes.headers['set-cookie'] || []) as string[];
              sessionCookies = this.mergeCookies(sessionCookies, this.parseCookies(rawCreateCookies));
            } catch (createErr: any) {
              console.warn(`⚠️ POST создания инклуда: ${createErr.message}`);
            }

            try {
              const refreshRes = await axios.get(`${this.baseUrl(credentials)}/sap/bc/adt/discovery`, {
                headers: {
                  ...this.authHeaders(credentials),
                  'X-CSRF-Token': 'Fetch',
                  ...(sessionCookies.length ? { Cookie: sessionCookies.join('; ') } : {}),
                },
                timeout: 15_000,
              });
              if (refreshRes.headers['x-csrf-token']) {
                csrfToken = refreshRes.headers['x-csrf-token'];
              }
              const refreshCookies = (refreshRes.headers['set-cookie'] || []) as string[];
              sessionCookies = this.mergeCookies(sessionCookies, this.parseCookies(refreshCookies));
            } catch (e: any) {
              console.warn(`⚠️ Не удалось обновить CSRF-токен: ${e.message}`);
            }

            try {
              const newLock = await this.lockObject(credentials, baseUri, csrfToken, sessionCookies);
              lockHandle = newLock.handle;
              sessionCookies = newLock.cookies;
            } catch (lockErr: any) {
              throw new Error(`Не удалось заблокировать объект после создания инклуда: ${lockErr.message}`);
            }
          } else {
            // Для обычных объектов — старая логика создания через POST
            const createUrl =
              `${this.baseUrl(credentials)}${targetUri}` +
              `?lockHandle=${encodeURIComponent(lockHandle)}` +
              (taskNumber ? `&corrNr=${encodeURIComponent(taskNumber)}` : '');

            try {
              await axios.post(createUrl, null, {
                headers: {
                  ...this.authHeaders(credentials),
                  'X-CSRF-Token': csrfToken,
                  'X-sap-adt-sessiontype': 'stateful',
                  ...(sessionCookies.length ? { Cookie: sessionCookies.join('; ') } : {}),
                },
                timeout: 15_000,
              });
              await axios.put(putUrl, source, { headers: putHeaders, timeout: 30_000 });
            } catch (retryError: any) {
              const retryMsg = retryError.response?.data
                ? String(retryError.response.data)
                : retryError.message;
              throw new Error(`Не удалось создать/записать объект ${targetUri}: ${retryMsg}`);
            }
          }
        } else {
          const detail = errData || putError.message;
          throw new Error(`Ошибка записи исходника (PUT): ${detail}`);
        }
      }
    } finally {
      if (lockHandle) {
        try {
          await this.unlockObject(credentials, baseUri, lockHandle, csrfToken, sessionCookies);
        } catch (e: any) {
          console.warn(`⚠️ Не удалось снять блокировку с ${objectName}: ${e.message}`);
        }
      }
    }

    const cacheType = objectType === 'CLAS_TEST' ? 'clas' : objectType.toLowerCase();
    this.cache.delete(`${cacheType}:${credentials.host}:${credentials.client}:${objectName}`);
    this.cache.delete(`whereused:${credentials.host}:${objectName}:${objectType}`);

    return { transportRequest: trNumber };
  }

  private async resolveTransportRequest(credentials: SapCredentials): Promise<string> {
    try {
      const requests = await this.getUserTransportRequests(credentials);
      const open = requests.find(r => r.status === 'D' || r.status === '' || !r.status);
      if (open) return open.number;
    } catch (e: any) {
      console.warn(`⚠️ Не удалось получить список запросов: ${e.message}`);
    }
    return this.createTransportRequest(credentials, `AI Assistant changes ${new Date().toISOString().slice(0, 10)}`);
  }

  async activateObject(credentials: SapCredentials, objectName: string, objectType: string): Promise<void> {
    const { token: csrfToken, cookies } = await this.fetchCsrfToken(credentials);
    objectName = objectName.toUpperCase();
    objectType = objectType.toUpperCase();
    const uriMap: Record<string, string> = {
      CLAS: `/sap/bc/adt/oo/classes/${objectName}`,
      CLAS_TEST: `/sap/bc/adt/oo/classes/${objectName}/includes/testclasses`,
      PROG: `/sap/bc/adt/programs/programs/${objectName}`,
      FUGR: `/sap/bc/adt/functions/groups/${objectName}`,
      INTF: `/sap/bc/adt/oo/interfaces/${objectName}`,
    };
    const uri = uriMap[objectType] ?? `/sap/bc/adt/oo/classes/${objectName}`;
    const activationUri = objectType === 'CLAS_TEST' ? uriMap['CLAS'] : uri;
    const activationType = objectType === 'CLAS_TEST' ? 'CLAS' : objectType;
    const xmlBody = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">',
      `  <adtcore:objectReference adtcore:uri="${activationUri}" adtcore:type="${activationType}" adtcore:name="${objectName}"/>`,
      '</adtcore:objectReferences>',
    ].join('\n');
    const url = `${this.baseUrl(credentials)}/sap/bc/adt/activation?method=activate`;
    const res = await axios.post(url, xmlBody, {
      headers: {
        ...this.authHeaders(credentials),
        'Content-Type': 'application/vnd.sap.adt.activation.request+xml; charset=utf-8',
        'X-CSRF-Token': csrfToken,
        Accept: 'application/vnd.sap.adt.activation.result+xml, application/xml, */*',
        ...(cookies.length ? { Cookie: cookies.join('; ') } : {}),
      },
      timeout: 60_000,
      validateStatus: (status) => status < 500,
    });
    const responseBody = typeof res.data === 'string' ? res.data : JSON.stringify(res.data ?? '');
    if (res.status >= 400) {
      const match = responseBody.match(/<(?:message|shortText)[^>]*>([^<]+)<\/(?:message|shortText)>/i);
      throw new Error(`Ошибка активации (HTTP ${res.status}): ${match ? match[1] : responseBody.slice(0, 300)}`);
    }
    this.assertActivationSuccess(responseBody, objectName);
  }

  extractAbapClassNames(text: string): string[] {
    const matches = text.match(/\b[ZY]?CL_[A-Z0-9_]{1,40}\b/g) ?? [];
    const EXCLUDE = new Set(['CLASS', 'SELECT', 'TYPE', 'DATA']);
    return [...new Set(matches.filter(m => !EXCLUDE.has(m)))].slice(0, 3);
  }

  extractTransportRequestNumbers(text: string): string[] {
    const matches = text.match(/\b[A-Z0-9]{3}[KW]\d{6}\b/gi) ?? [];
    return [...new Set(matches.map(m => m.toUpperCase()))];
  }
}