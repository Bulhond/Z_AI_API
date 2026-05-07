import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { ChatRequestDto } from './dto/chat-request.dto';
import { ProxyAgent, Agent, setGlobalDispatcher } from 'undici';
import { PrismaService } from '../../prisma/prisma.service';
import { SapSoapService, SapCredentials, SapMonitorData } from '../sap/sap-soap.service';
import { SapAdtService, UnitTestResult, WhereUsedEntry } from '../sap/sap-adt.service';

@Injectable()
export class AiService {
  private readonly geminiClient: GoogleGenerativeAI;

  constructor(
    private prisma: PrismaService,
    private sapSoap: SapSoapService,
    private sapAdt: SapAdtService,
  ) {
    const TIMEOUT_MS = 55_000;
    const agentOpts = { connectTimeout: 10_000, headersTimeout: TIMEOUT_MS, bodyTimeout: TIMEOUT_MS };

    if (process.env.GEMINI_PROXY_URL) {
      setGlobalDispatcher(new ProxyAgent({ uri: process.env.GEMINI_PROXY_URL, ...agentOpts }));
      console.log('🤖 AI Service: Глобальный прокси установлен (undici)');
    } else {
      setGlobalDispatcher(new Agent(agentOpts));
    }

    this.geminiClient = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
  }

  async checkGeminiConnection() {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${process.env.GEMINI_API_KEY || ''}`;
      const response = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);
      if (response.ok) return { status: 'online', details: 'Соединение через прокси успешно установлено' };
      return {
        status: response.status === 400 || response.status === 403 ? 'online' : 'offline',
        details: `Google ответил со статусом HTTP ${response.status}. Прокси работает, но есть ошибка API.`,
      };
    } catch (error: any) {
      return { status: 'offline', details: `Ошибка сети/прокси: ${error.message}` };
    }
  }

  async getGeminiModels() {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${process.env.GEMINI_API_KEY || ''}`;
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Google API ответил статусом ${response.status}`);
      const data = await response.json();
      return data.models
        .filter((m: any) => m.supportedGenerationMethods.includes('generateContent'))
        .map((m: any) => ({
          name: m.name.replace('models/', ''),
          displayName: m.displayName,
          description: m.description,
          inputTokenLimit: m.inputTokenLimit,
          outputTokenLimit: m.outputTokenLimit,
        }));
    } catch (error: any) {
      throw new BadRequestException(`Не удалось загрузить модели: ${error.message}`);
    }
  }

  async getUserSessions(userId: number) {
    const ownSessions = await this.prisma.chatSession.findMany({
      where: { userId },
      orderBy: { updatedAt: 'desc' },
    });

    const participantRows = await this.prisma.chatParticipant.findMany({
      where: { userId },
      include: { session: true },
    });

    const sharedSessions = participantRows.map(p => ({
      ...p.session,
      isShared: true,
    }));

    const ownWithFlag = ownSessions.map(s => ({ ...s, isShared: false }));

    return [...ownWithFlag, ...sharedSessions].sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  async getSessionMessages(sessionId: number, userId: number) {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
    });

    // Если не владелец — проверяем участие
    if (!session) {
      const participant = await this.prisma.chatParticipant.findUnique({
        where: { sessionId_userId: { sessionId, userId } },
      });
      if (!participant) throw new NotFoundException('Чат не найден');
    }

    return this.prisma.chatMessage.findMany({
      where: { sessionId },
      orderBy: { createdAt: 'asc' },
    });
  }

  async createSession(userId: number, title: string, settings?: any) {
    return this.prisma.chatSession.create({
      data: {
        userId, title,
        clarifierEnabled: settings?.clarifierEnabled ?? false,
        abapEnabled: settings?.abapEnabled ?? false,
        sapVersion: settings?.sapVersion ?? null,
        sapLogonEnabled: settings?.sapLogonEnabled ?? false,
        sapHost: settings?.sapHost ?? null,
        sapClient: settings?.sapClient ?? null,
        sapUsername: settings?.sapUsername ?? null,
        sapPassword: settings?.sapPassword ?? null,
      },
    });
  }

  async updateSessionSettings(sessionId: number, userId: number, settings: any) {
    const data: any = {};
    const fields = ['clarifierEnabled', 'abapEnabled', 'sapVersion', 'sapLogonEnabled', 'sapHost', 'sapClient', 'sapUsername', 'sapPassword'];
    for (const f of fields) if (settings[f] !== undefined) data[f] = settings[f];
    return this.prisma.chatSession.updateMany({ where: { id: sessionId, userId }, data });
  }

  async renameSession(sessionId: number, userId: number, title: string) {
    return this.prisma.chatSession.updateMany({ where: { id: sessionId, userId }, data: { title } });
  }

  async deleteSession(sessionId: number, userId: number) {
    return this.prisma.chatSession.deleteMany({ where: { id: sessionId, userId } });
  }

  private getCredentials(session: any): SapCredentials {
    return { host: session.sapHost, client: session.sapClient, username: session.sapUsername, password: session.sapPassword };
  }

  private requireSession(session: any | null, sessionId: number): asserts session is NonNullable<typeof session> {
    if (!session) throw new NotFoundException('Чат не найден');
  }

  private requireSapConfigured(session: any): void {
    if (!session.sapHost || !session.sapClient || !session.sapUsername || !session.sapPassword)
      throw new BadRequestException('SAP не настроен (не заполнены все поля подключения)');
  }

  // ─── Unit Tests ──────────────────────────────────────────────────────────────

  async runUnitTests(
    sessionId: number,
    userId: number,
    body: { objectName: string; objectType?: string },
  ): Promise<{ result: UnitTestResult; summary: string }> {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    this.requireSession(session, sessionId);
    this.requireSapConfigured(session);

    const credentials = this.getCredentials(session);
    const objectType = (body.objectType || 'CLAS').toUpperCase();

    try {
      const result = await this.sapAdt.runUnitTests(credentials, body.objectName, objectType);
      const summary = this.formatUnitTestSummary(body.objectName, result);
      return { result, summary };
    } catch (error: any) {
      throw new BadRequestException(`Ошибка запуска Unit тестов: ${error.message}`);
    }
  }

  private formatUnitTestSummary(objectName: string, result: UnitTestResult): string {
    if (result.totalTests === 0) {
      return `⚠️ Для ${objectName.toUpperCase()} не найдено ABAP Unit тестов. Попросите AI сгенерировать их.`;
    }
    const icon = result.status === 'passed' ? '✅' : result.status === 'failed' ? '❌' : '⛔';
    const parts = [`${icon} **Unit тесты ${objectName.toUpperCase()}**: ${result.totalTests} тест(ов)`];
    if (result.passedTests > 0) parts.push(`✅ ${result.passedTests} прошли`);
    if (result.failedTests > 0) parts.push(`❌ ${result.failedTests} упали`);
    if (result.errorTests > 0) parts.push(`⛔ ${result.errorTests} ошибки`);
    if (result.duration > 0) parts.push(`⏱ ${result.duration}с`);

    const failDetails = result.testClasses
      .flatMap(c => c.methods.filter(m => m.status !== 'passed').map(m => `  - ${c.name}.${m.name}: ${m.message || 'нет деталей'}`))
      .slice(0, 5);
    if (failDetails.length > 0) parts.push('\n**Провалившиеся тесты:**\n' + failDetails.join('\n'));

    return parts.join(' | ');
  }

  // ─── Where-Used ──────────────────────────────────────────────────────────────

  async getWhereUsed(
    sessionId: number,
    userId: number,
    body: { objectName: string; objectType: string; maxResults?: number },
  ): Promise<{ entries: WhereUsedEntry[]; count: number; riskLevel: 'low' | 'medium' | 'high' }> {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    this.requireSession(session, sessionId);
    this.requireSapConfigured(session);

    const credentials = this.getCredentials(session);

    try {
      const entries = await this.sapAdt.getWhereUsed(
        credentials,
        body.objectName,
        body.objectType,
        body.maxResults ?? 30,
      );

      // Оцениваем уровень риска изменения
      const riskLevel: 'low' | 'medium' | 'high' =
        entries.length === 0 ? 'low' :
          entries.length <= 5 ? 'low' :
            entries.length <= 20 ? 'medium' : 'high';

      return { entries, count: entries.length, riskLevel };
    } catch (error: any) {
      throw new BadRequestException(`Ошибка where-used для ${body.objectName}: ${error.message}`);
    }
  }

  // ─── Monitor ─────────────────────────────────────────────────────────────────

  async getSapMonitor(
    sessionId: number,
    userId: number,
    params: { hoursBack: number; jobUser: string },
  ): Promise<SapMonitorData> {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    this.requireSession(session, sessionId);
    this.requireSapConfigured(session);

    const credentials = this.getCredentials(session);

    try {
      return await this.sapSoap.getMonitorData(credentials, params.hoursBack, params.jobUser);
    } catch (error: any) {
      throw new BadRequestException(`Ошибка мониторинга SAP: ${error.message}`);
    }
  }

  // ─── SAP test connection ──────────────────────────────────────────────────────

  async testSapConnection(sessionId: number, userId: number) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    if (!session.sapHost || !session.sapClient || !session.sapUsername || !session.sapPassword)
      return { ok: false, message: 'Не заполнены все данные для подключения к SAP' };
    return this.sapSoap.testConnection(this.getCredentials(session));
  }

  // ─── Generate Response ───────────────────────────────────────────────────────

  async createShareLink(sessionId: number, userId: number) {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, userId },
    });
    if (!session) throw new NotFoundException('Чат не найден');

    const existing = await this.prisma.chatShareInvite.findFirst({
      where: { sessionId },
    });
    if (existing) return { token: existing.token };

    const crypto = await import('crypto');
    const token = crypto.randomBytes(24).toString('hex');

    await this.prisma.chatShareInvite.create({
      data: { sessionId, token },
    });

    return { token };
  }

  async joinSharedSession(token: string, userId: number) {
    const invite = await this.prisma.chatShareInvite.findUnique({
      where: { token },
      include: { session: true },
    });
    if (!invite) throw new NotFoundException('Приглашение не найдено или устарело');

    if (invite.session.userId === userId) {
      return { sessionId: invite.sessionId, alreadyOwner: true };
    }

    await this.prisma.chatParticipant.upsert({
      where: { sessionId_userId: { sessionId: invite.sessionId, userId } },
      create: { sessionId: invite.sessionId, userId },
      update: {},
    });

    return { sessionId: invite.sessionId };
  }

  async leaveSharedSession(sessionId: number, userId: number) {
    const deleted = await this.prisma.chatParticipant.deleteMany({
      where: { sessionId, userId },
    });
    if (deleted.count === 0) throw new NotFoundException('Вы не участник этого чата');
    return { ok: true };
  }

  async generateResponse(chatRequest: ChatRequestDto, userId: number) {
    const {
      provider, model, prompt, tools, attachments, sessionId,
      clarifierEnabled, abapEnabled, sapVersion,
      sapLogonEnabled, sapHost, sapClient, sapUsername, sapPassword,
      deepseekTemperature,
    } = chatRequest;

    let currentSessionId = sessionId;
    let session: any;

    if (!currentSessionId) {
      const title = prompt ? prompt.substring(0, 30) + '...' : 'Новый чат (Файл)';
      session = await this.createSession(userId, title, {
        clarifierEnabled, abapEnabled, sapVersion,
        sapLogonEnabled, sapHost, sapClient, sapUsername, sapPassword,
      });
      currentSessionId = session.id;
    } else {
      session = await this.prisma.chatSession.findFirst({ where: { id: currentSessionId, userId } });
      if (!session) throw new NotFoundException('Чат не найден');

      const hasUpdates =
        clarifierEnabled !== undefined || abapEnabled !== undefined || sapVersion !== undefined ||
        sapLogonEnabled !== undefined || sapHost !== undefined || sapClient !== undefined ||
        sapUsername !== undefined || sapPassword !== undefined;

      if (hasUpdates) {
        await this.updateSessionSettings(currentSessionId, userId, {
          clarifierEnabled, abapEnabled, sapVersion,
          sapLogonEnabled, sapHost, sapClient, sapUsername, sapPassword,
        });
        session = {
          ...session,
          clarifierEnabled: clarifierEnabled ?? session.clarifierEnabled,
          abapEnabled: abapEnabled ?? session.abapEnabled,
          sapVersion: sapVersion ?? session.sapVersion,
          sapLogonEnabled: sapLogonEnabled ?? session.sapLogonEnabled,
          sapHost: sapHost ?? session.sapHost,
          sapClient: sapClient ?? session.sapClient,
          sapUsername: sapUsername ?? session.sapUsername,
          sapPassword: sapPassword ?? session.sapPassword,
        };
      }
    }

    const previousMessages = await this.prisma.chatMessage.findMany({
      where: { sessionId: currentSessionId! },
      orderBy: { createdAt: 'asc' },
    });

    console.log(
      `🤖 Чат ID: ${currentSessionId} | В памяти: ${previousMessages.length} | ` +
      `clarifier=${session.clarifierEnabled} abap=${session.abapEnabled} ` +
      `sapLogon=${session.sapLogonEnabled}`,
    );

    await this.prisma.chatMessage.create({
      data: {
        sessionId: currentSessionId!,
        role: 'user',
        content: prompt?.trim() ? prompt : '[Вложение/Файл]',
      },
    });

    await this.prisma.chatSession.update({
      where: { id: currentSessionId! },
      data: { updatedAt: new Date() },
    });

    // ── SAP контекст ──────────────────────────────────────────────────────────
    let sapContext = '';
    if (session.sapLogonEnabled && session.sapHost && session.sapClient && session.sapUsername && session.sapPassword) {
      const credentials: SapCredentials = this.getCredentials(session);

      // Метаданные таблиц / OData
      try {
        sapContext = await this.sapSoap.buildContext(credentials, prompt || '');
        console.log('📡 SAP контекст собран успешно');
      } catch (err: any) {
        console.error('⚠️ Ошибка SAP контекста:', err.message);
        sapContext = `Ошибка получения данных из SAP: ${err.message}`;
      }

      // ADT: текущий исходный код упомянутых классов
      try {
        const adtContext = await this.buildAdtContext(credentials, prompt || '');
        if (adtContext) {
          sapContext = sapContext ? `${sapContext}\n\n${adtContext}` : adtContext;
          console.log('📡 ADT контекст (ABAP код) добавлен');
        }
      } catch (err: any) {
        console.error('⚠️ Ошибка ADT контекста:', err.message);
      }

      // Where-used контекст: если AI предлагает изменить класс — показываем кто его использует
      try {
        const whereUsedContext = await this.buildWhereUsedContext(credentials, prompt || '');
        if (whereUsedContext) {
          sapContext = sapContext ? `${sapContext}\n\n${whereUsedContext}` : whereUsedContext;
          console.log('📡 Where-used контекст добавлен');
        }
      } catch (err: any) {
        console.error('⚠️ Ошибка where-used контекста:', err.message);
      }

      // Мониторинг: если пользователь спрашивает про ошибки/дампы/задания
      const isMonitorQuery = /дамп|ошибк|лог|задани|sm21|st22|sm37|monitor|job|crash|dump/i.test(prompt || '');
      if (isMonitorQuery) {
        try {
          const monitorData = await this.sapSoap.getMonitorData(credentials, 2);
          const monitorContext = this.buildMonitorContext(monitorData);
          if (monitorContext) {
            sapContext = sapContext ? `${sapContext}\n\n${monitorContext}` : monitorContext;
            console.log('📡 Monitor контекст добавлен');
          }
        } catch (err: any) {
          console.error('⚠️ Ошибка Monitor контекста:', err.message);
        }
      }
    }

    let aiResponseText = '';
    if (provider === 'gemini') {
      aiResponseText = await this.callGemini(
        model, prompt, tools, attachments, previousMessages,
        {
          clarifierEnabled: !!session.clarifierEnabled,
          abapEnabled: !!session.abapEnabled,
          sapVersion: session.sapVersion || null,
          sapContext,
          sapLogonEnabled: !!session.sapLogonEnabled,
        },
      );
    } else if (provider === 'deepseek') {
      aiResponseText = await this.callDeepSeek(
        model,
        prompt,
        tools,
        attachments,
        previousMessages,
        {
          clarifierEnabled: !!session.clarifierEnabled,
          abapEnabled: !!session.abapEnabled,
          sapVersion: session.sapVersion || null,
          sapContext,
          sapLogonEnabled: !!session.sapLogonEnabled,
          deepseekTemperature: deepseekTemperature ?? 1.0,
        },
      );
    }

    const parsedAssistantResponse = this.parseAssistantResponse(
      aiResponseText,
      !!session.clarifierEnabled,
      !!session.abapEnabled,
    );

    const aiMessage = await this.prisma.chatMessage.create({
      data: {
        sessionId: currentSessionId!,
        role: 'assistant',
        content: parsedAssistantResponse.text,
        type: 'text',
        meta: (() => {
          const m: any = {};
          if (parsedAssistantResponse.suggestions?.length) m.suggestions = parsedAssistantResponse.suggestions;
          if (parsedAssistantResponse.abapChange) m.abapChange = parsedAssistantResponse.abapChange;
          return Object.keys(m).length ? JSON.stringify(m) : null;
        })(),
      },
    });

    return {
      reply: parsedAssistantResponse.text,
      type: 'text',
      suggestions: parsedAssistantResponse.suggestions,
      abapChange: parsedAssistantResponse.abapChange,
      sessionId: currentSessionId!,
      messageId: aiMessage.id,
    };
  }

  // ─── Контекст where-used для AI ──────────────────────────────────────────────

  private async buildWhereUsedContext(credentials: SapCredentials, prompt: string): Promise<string> {
    // Только если промпт содержит намерение изменить код
    const isChangeIntent = /измени|добавь|удали|рефакт|перепиши|обнови|fix|change|refactor|update|modify/i.test(prompt);
    if (!isChangeIntent) return '';

    const classNames = this.sapAdt.extractAbapClassNames(prompt);
    if (classNames.length === 0) return '';

    const parts: string[] = [];
    for (const className of classNames) {
      try {
        const entries = await this.sapAdt.getWhereUsed(credentials, className, 'CLAS', 20);
        if (entries.length === 0) {
          parts.push(`## Where-used: ${className}\nНикто не использует этот класс — изменение безопасно.`);
        } else {
          const lines = entries.slice(0, 10).map(e =>
            `  - ${e.objectName} (${e.objectTypeDesc || e.objectType})${e.line > 0 ? ` строка ${e.line}` : ''}`,
          );
          const riskLevel = entries.length <= 5 ? '🟡 Средний' : entries.length <= 20 ? '🟠 Повышенный' : '🔴 Высокий';
          parts.push(
            `## Where-used: ${className}\n` +
            `Риск изменения: ${riskLevel} (используется в ${entries.length} объектах)\n` +
            `Использующие объекты (первые 10):\n${lines.join('\n')}\n` +
            `ВАЖНО: Перед изменением убедись, что правка не сломает перечисленные объекты.`,
          );
        }
      } catch (err: any) {
        // Where-used недоступен — не прерываем
      }
    }
    return parts.join('\n\n');
  }

  // ─── Контекст мониторинга для AI ─────────────────────────────────────────────

  private buildMonitorContext(data: SapMonitorData): string {
    const parts: string[] = ['## Данные мониторинга SAP (последние 2 часа)'];

    // Дампы — самое важное
    if (data.dumps.length > 0) {
      const dumpLines = data.dumps.slice(0, 10).map(d =>
        `  - [${d.timestamp}] ${d.exception} | Пользователь: ${d.user} | Программа: ${d.program}${d.shortText ? ` | ${d.shortText}` : ''}`,
      );
      parts.push(`### ST22 Дампы (${data.dumps.length}):\n${dumpLines.join('\n')}`);
    } else {
      parts.push('### ST22 Дампы: нет дампов за период');
    }

    // Системный лог — только ошибки
    const errorLogs = data.systemLogs.filter(l => l.type === 'E' || l.type === 'A' || l.type === 'W');
    if (errorLogs.length > 0) {
      const logLines = errorLogs.slice(0, 10).map(l =>
        `  - [${l.timestamp}] ${l.type}: ${l.message}${l.user ? ` | ${l.user}` : ''}`,
      );
      parts.push(`### SM21 Системный лог — ошибки (${errorLogs.length}):\n${logLines.join('\n')}`);
    }

    // Фоновые задания — только проблемные
    const problematicJobs = data.backgroundJobs.filter(j => j.status === 'cancelled');
    if (problematicJobs.length > 0) {
      const jobLines = problematicJobs.slice(0, 10).map(j =>
        `  - ${j.jobName} | ${j.statusText} | ${j.user} | ${j.startTime}`,
      );
      parts.push(`### SM37 Отменённые задания (${problematicJobs.length}):\n${jobLines.join('\n')}`);
    }

    if (data.errors.length > 0) {
      const errLines = data.errors.map(e => `  - ${e.source}: ${e.message}`);
      parts.push(`### Ошибки сбора данных:\n${errLines.join('\n')}`);
    }

    return parts.join('\n\n');
  }

  private parseAssistantResponse(
    text: string,
    isClarifierEnabled: boolean,
    isAbapEnabled: boolean,
  ): { text: string; suggestions?: string[]; abapChange?: { objectName: string; objectType: string; source: string } } {
    if (!text) return { text: '' };
    
    let cleaned = text.trim();
    let reasoningPrefix = '';

    const reasoningRegex = /^:::REASONING:::\n([\s\S]*?)\n:::END_REASONING:::\n?/;
    const match = cleaned.match(reasoningRegex);
    
    if (match) {
      const reasoningContent = match[1];
      const quotedReasoning = reasoningContent.split('\n').map(line => `> ${line}`).join('\n');
      reasoningPrefix = `**💭 Цепочка размышлений:**\n\n${quotedReasoning}\n\n---\n\n`;
      cleaned = cleaned.replace(reasoningRegex, '').trim();
    } else {
      const htmlRegex = /^(<details>[\s\S]*?<\/details>\s*)/i;
      const htmlMatch = cleaned.match(htmlRegex);
      if (htmlMatch) {
        reasoningPrefix = htmlMatch[1];
        cleaned = cleaned.replace(htmlRegex, '').trim();
      }
    }

    if (isClarifierEnabled || isAbapEnabled) {
      const mdPattern = new RegExp('^\\x60\\x60\\x60(?:json)?\\s*([\\s\\S]*?)\\s*\\x60\\x60\\x60$', 'i');
      const fenceMatch = cleaned.match(mdPattern);
      if (fenceMatch) cleaned = fenceMatch[1].trim();

      if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
        try {
          const parsed = JSON.parse(cleaned);
          if (parsed.text) {
            return {
              text: reasoningPrefix + parsed.text,
              suggestions: Array.isArray(parsed.suggestions) ? parsed.suggestions.map(String) : undefined,
              abapChange: parsed.abapChange ? {
                objectName: String(parsed.abapChange.objectName || ''),
                objectType: String(parsed.abapChange.objectType || 'CLAS'),
                source: String(parsed.abapChange.source || ''),
              } : undefined,
            };
          }
        } catch (e: any) {
          console.warn('⚠️ Ошибка парсинга JSON от ИИ, фоллбэк на текст:', e.message);
        }
      }
    }
    
    return { text: reasoningPrefix + cleaned };
  }

  private buildSystemPrompt(opts: {
    clarifierEnabled: boolean;
    abapEnabled: boolean;
    sapVersion: string | null;
    sapContext?: string;
    sapLogonEnabled?: boolean;
  }): string | undefined {
    const parts: string[] = [];

    parts.push('Ты — AI технический ассистент компании Зентип. Отвечай дружелюбно и по делу на русском языке.');

    if (opts.abapEnabled) {
      const sapWriteNote = opts.sapLogonEnabled
        ? 'РЕЖИМ РЕДАКТИРОВАНИЯ ABAP КОДА АКТИВЕН. Когда предлагаешь изменить ABAP код — отвечай СТРОГО в формате JSON (без markdown).'
        : 'РЕЖИМ ПРЕДЛОЖЕНИЯ ABAP ИЗМЕНЕНИЙ. Когда предлагаешь изменить код — отвечай в формате JSON (без markdown). Пользователь сможет применить изменения позже, подключив SAP Logon.';

      parts.push(
        sapWriteNote + '\n' +
        'Формат ответа при предложении изменений кода:\n' +
        '{\n' +
        '  "text": "Объяснение изменений на русском языке",\n' +
        '  "abapChange": {\n' +
        '    "objectName": "ZCL_MY_CLASS",\n' +
        '    "objectType": "CLAS",\n' +
        '    "source": "полный исходный код объекта"\n' +
        '  }\n' +
        '}\n' +
        'Типы объектов: CLAS (класс), PROG (программа), FUGR (функц. группа), INTF (интерфейс), DDLS (CDS View).\n' +
        '🚨 UNIT ТЕСТЫ: Если просят сгенерировать ABAP Unit тесты — "objectType": "CLAS_TEST", в "source" только код тестового инклуда.\n' +
        'КРИТИЧЕСКИ ВАЖНО: source — ПОЛНЫЙ код объекта. Если в контексте есть текущий код — используй его как основу.\n' +
        '⚠️ WHERE-USED: Если в контексте указано что объект используется во многих местах — ОБЯЗАТЕЛЬНО предупреди об этом в "text" и объясни возможные риски изменения.\n' +
        'Если только объясняешь без предложения изменений — отвечай обычным текстом без JSON.',
      );
    }

    if (opts.sapContext) {
      parts.push(
        'ВНИМАНИЕ: У тебя ЕСТЬ автоматический доступ к SAP системе пользователя!\n\n' +
        'ПРАВИЛА ПО РАБОТЕ С SAP КОНТЕКСТОМ:\n' +
        '1. Отвечай ТОЛЬКО на основе предоставленного ниже контекста.\n' +
        '2. Если в контексте есть данные ST22/SM21/SM37 — проанализируй их и дай конкретные рекомендации.\n' +
        '3. Если в контексте есть where-used с высоким количеством зависимостей — предупреди о рисках изменения.\n' +
        '4. Если запрошенной таблицы или сущности нет в контексте, честно скажи об этом.\n\n' +
        '--- КОНТЕКСТ ИЗ SAP ---\n' +
        opts.sapContext + '\n-----------------------',
      );
    }

    if (opts.clarifierEnabled) {
      parts.push(
        'РЕЖИМ "УТОЧНЯЮЩИЕ ВОПРОСЫ" ВКЛЮЧЕН.\n' +
        'Твой ответ ВСЕГДА должен быть строго в формате валидного JSON (БЕЗ markdown-разметки). Формат:\n' +
        '{\n' +
        '  "text": "Твой подробный ответ или уточняющий вопрос",\n' +
        '  "suggestions": ["Вариант ответа 1", "Вариант 2", "Показать код"]\n' +
        '}\n' +
        'Массив suggestions должен содержать 2-4 коротких варианта.',
      );
    }

    return parts.length > 0 ? parts.join('\n\n') : undefined;
  }

  private async callGemini(
    modelName: string, prompt?: string, tools?: string[],
    attachments?: any[], history: any[] = [],
    agentOpts: {
      clarifierEnabled: boolean; abapEnabled: boolean;
      sapVersion: string | null; sapContext?: string; sapLogonEnabled?: boolean;
    } = { clarifierEnabled: false, abapEnabled: false, sapVersion: null },
    isRetry = false,
  ): Promise<string> {
    try {
      const systemInstruction = this.buildSystemPrompt(agentOpts);
      const model = this.geminiClient.getGenerativeModel({
        model: modelName,
        ...(systemInstruction ? { systemInstruction } : {}),
      });

      const formattedHistory: any[] = [];
      let expectedRole = 'user';
      for (const msg of history) {
        const mappedRole = msg.role === 'assistant' ? 'model' : 'user';
        if (mappedRole === expectedRole) {
          const textContent = msg.content?.trim() ? msg.content : '[Вложение]';
          formattedHistory.push({ role: mappedRole, parts: [{ text: textContent }] });
          expectedRole = expectedRole === 'user' ? 'model' : 'user';
        }
      }
      if (formattedHistory.length > 0 && formattedHistory[formattedHistory.length - 1].role === 'user') {
        formattedHistory.pop();
      }

      const chat = model.startChat({ history: formattedHistory });
      const currentParts: any[] = [];
      if (prompt?.trim()) currentParts.push({ text: prompt });
      else if (attachments?.length) currentParts.push({ text: 'Опиши это изображение.' });
      if (attachments?.length) attachments.forEach(att => currentParts.push({ inlineData: { data: att.data, mimeType: att.mimeType } }));

      const result = await chat.sendMessage(currentParts);
      return result.response.text();
    } catch (error: any) {
      const errorMsg = error.message || '';
      const isRateLimited = errorMsg.includes('429') || errorMsg.includes('Too Many Requests') || errorMsg.includes('RESOURCE_EXHAUSTED');
      if (isRateLimited && !isRetry) {
        const retryMatch = errorMsg.match(/retry[_ ]in[_ ]([\d.]+)s/i);
        const retrySeconds = retryMatch ? Math.ceil(parseFloat(retryMatch[1])) + 1 : 20;
        if (retrySeconds <= 35) {
          console.warn(`⏳ Rate limit на модели ${modelName}, ожидание ${retrySeconds}с...`);
          await new Promise(resolve => setTimeout(resolve, retrySeconds * 1000));
          return this.callGemini(modelName, prompt, tools, attachments, history, agentOpts, true);
        }
      }
      const isOverloaded = errorMsg.includes('503') || errorMsg.includes('high demand') || errorMsg.includes('500');
      if (isOverloaded && !isRetry && modelName !== 'gemini-2.0-flash') {
        console.warn(`⚠️ Модель ${modelName} перегружена. Откат на gemini-2.0-flash...`);
        return this.callGemini('gemini-2.0-flash', prompt, tools, attachments, history, agentOpts, true);
      }
      throw new BadRequestException(`Ошибка Gemini API: ${errorMsg}`);
    }
  }

  private async callDeepSeek(
    modelName: string,
    prompt?: string,
    tools?: string[],
    attachments?: any[],
    history: any[] = [],
    agentOpts: {
      clarifierEnabled: boolean;
      abapEnabled: boolean;
      sapVersion: string | null;
      sapContext?: string;
      sapLogonEnabled?: boolean;
      deepseekTemperature?: number;
    } = { clarifierEnabled: false, abapEnabled: false, sapVersion: null },
  ): Promise<string> {
    const apiKey = process.env.DEEPSEEK_API_KEY || '';
    if (!apiKey) throw new BadRequestException('DEEPSEEK_API_KEY не настроен');

    const isReasonerModel = modelName === 'deepseek-reasoner';

    const systemPrompt = this.buildSystemPrompt(agentOpts);
    const messages: any[] = [];

    if (systemPrompt) {
      messages.push({ role: 'system', content: systemPrompt });
    }

    for (const msg of history) {
      const role = msg.role === 'assistant' ? 'assistant' : 'user';
      const content = msg.content?.trim() ? msg.content : '[Вложение]';
      messages.push({ role, content });
    }

    const userParts: string[] = [];
    if (prompt?.trim()) userParts.push(prompt.trim());
    if (attachments && attachments.length > 0) {
      const imageCount = attachments.filter(a => a.mimeType?.startsWith('image/')).length;
      if (imageCount > 0) {
        userParts.push(
          `[Пользователь прикрепил ${imageCount} изображени${imageCount === 1 ? 'е' : 'я/ий'}, ` +
          `но модель ${modelName} не поддерживает анализ изображений через API.]`,
        );
      }
    }
    if (userParts.length === 0) userParts.push('[Пустое сообщение]');
    messages.push({ role: 'user', content: userParts.join('\n') });

    const needsJsonOutput = (agentOpts.clarifierEnabled || agentOpts.abapEnabled) && !isReasonerModel;
    
    // Блокируем температуру 0.6 для Reasoner, для Chat используем настройку из UI
    const temperature = isReasonerModel ? 0.6 : (agentOpts.deepseekTemperature ?? 1.0);

    const requestBody: any = {
      model: modelName,
      messages,
      max_tokens: 8192, 
      temperature,
      ...(needsJsonOutput ? { response_format: { type: 'json_object' } } : {}),
    };

    let response: any;
    try {
      const res = await fetch('https://api.deepseek.com/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
      });

      if (!res.ok) {
        const errText = await res.text();
        const errJson = (() => { try { return JSON.parse(errText); } catch { return null; } })();
        const errMsg = errJson?.error?.message || errText || `HTTP ${res.status}`;
        if (res.status === 429) throw new BadRequestException(`429 Too Many Requests: ${errMsg}`);
        throw new BadRequestException(`DeepSeek API ошибка (${res.status}): ${errMsg}`);
      }

      response = await res.json();
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`DeepSeek API недоступен: ${err.message}`);
    }

    const choice = response.choices?.[0];
    if (!choice) throw new BadRequestException('DeepSeek API вернул пустой ответ');

    let resultText = choice.message?.content || '';
    const reasoningContent = choice.message?.reasoning_content;

    if (reasoningContent && resultText) {
      resultText =
        `:::REASONING:::\n${reasoningContent}\n:::END_REASONING:::\n` +
        resultText;
    }

    return resultText;
  }

  private async buildAdtContext(credentials: SapCredentials, prompt: string): Promise<string> {
    const classNames = this.sapAdt.extractAbapClassNames(prompt);
    const parts: string[] = [];
    for (const className of classNames) {
      try {
        const source = await this.sapAdt.readClassSource(credentials, className);
        const limited = source.length > 15_000
          ? source.substring(0, 15_000) + '\n... [обрезано - показаны первые 15000 символов]'
          : source;
        parts.push(
          `## Текущий исходный код класса ${className} (из SAP)\n` +
          `Используй этот код как основу при предложении изменений!\n` +
          `\`\`\`abap\n${limited}\n\`\`\``,
        );
      } catch (err: any) {
        parts.push(`## Класс ${className}\n❌ Не удалось получить код: ${err.message}`);
      }
    }
    return parts.join('\n\n');
  }

  async getSapDiff(
    sessionId: number, userId: number,
    body: { objectName: string; objectType: string; newSource: string },
  ) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    if (!session.sapHost || !session.sapUsername) throw new BadRequestException('SAP не настроен для этого чата');

    const credentials = this.getCredentials(session);
    let currentSource = '';
    try {
      if (body.objectType === 'CLAS') currentSource = await this.sapAdt.readClassSource(credentials, body.objectName);
      else if (body.objectType === 'PROG') currentSource = await this.sapAdt.readProgramSource(credentials, body.objectName);
    } catch { /* объект может не существовать */ }

    return { currentSource, objectName: body.objectName, objectType: body.objectType };
  }

  async writeSapObject(
    sessionId: number, userId: number,
    body: { objectName: string; objectType: string; newSource: string; transportRequest?: string },
  ) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    this.requireSapConfigured(session);

    const credentials = this.getCredentials(session);
    try {
      const result = await this.sapAdt.writeObjectSource(
        credentials, body.objectName, body.objectType, body.newSource, body.transportRequest,
      );
      return {
        ok: true,
        message: `${body.objectType} ${body.objectName.toUpperCase()} сохранён`,
        transportRequest: result.transportRequest,
      };
    } catch (error: any) {
      const errorMessage = error.response?.data
        ? (typeof error.response.data === 'string' ? error.response.data : JSON.stringify(error.response.data))
        : error.message;
      throw new BadRequestException(`Ошибка SAP ADT при записи: ${errorMessage}`);
    }
  }

  async getTransportRequest(sessionId: number, userId: number, requestNumber: string) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    if (!session.sapHost || !session.sapUsername) throw new BadRequestException('SAP не настроен');
    return this.sapAdt.getTransportRequest(this.getCredentials(session), requestNumber);
  }

  async getUserTransportRequests(sessionId: number, userId: number) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    this.requireSapConfigured(session);
    try {
      return await this.sapAdt.getUserTransportRequests(this.getCredentials(session));
    } catch (error: any) {
      const errorMessage = error.response?.data
        ? (typeof error.response.data === 'string' ? error.response.data : JSON.stringify(error.response.data))
        : error.message;
      throw new BadRequestException(`Ошибка SAP ADT: ${errorMessage}`);
    }
  }

  async createTransportRequest(sessionId: number, userId: number, body: { description: string; target?: string }) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    if (!session.sapHost || !session.sapUsername) throw new BadRequestException('SAP не настроен');
    const number = await this.sapAdt.createTransportRequest(this.getCredentials(session), body.description, body.target);
    return { number, message: `Транспортный запрос ${number} создан` };
  }

  async activateSapObject(sessionId: number, userId: number, body: { objectName: string; objectType: string }) {
    const session = await this.prisma.chatSession.findFirst({ where: { id: sessionId, userId } });
    if (!session) throw new NotFoundException('Чат не найден');
    this.requireSapConfigured(session);

    const credentials = this.getCredentials(session);
    try {
      await this.sapAdt.activateObject(credentials, body.objectName, body.objectType);
      return { ok: true, message: `${body.objectType} ${body.objectName.toUpperCase()} активирован` };
    } catch (error: any) {
      let msg = error.message;
      if (error.response?.data) {
        const dataStr = typeof error.response.data === 'string' ? error.response.data : JSON.stringify(error.response.data);
        const match = dataStr.match(/<(?:message|shortText)[^>]*>([^<]+)<\/(?:message|shortText)>/i);
        if (match) msg = match[1]; else msg = dataStr;
      }
      throw new BadRequestException(`Ошибка SAP ADT при активации: ${msg}`);
    }
  }
}