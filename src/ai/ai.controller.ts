import {
  Controller, Post, Body, Get, Param, Delete, Patch, Query,
  ParseIntPipe, UseGuards, Request
} from '@nestjs/common';
import { AiService } from './ai.service';
import { ChatRequestDto } from './dto/chat-request.dto';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';

@Controller('ai')
@UseGuards(JwtAuthGuard)
export class AiController {
  constructor(private readonly aiService: AiService) { }

  @Get('sessions')
  async getSessions(@Request() req) {
    return this.aiService.getUserSessions(req.user.sub);
  }

  @Post('sessions')
  async createSession(@Request() req, @Body('title') title?: string) {
    return this.aiService.createSession(req.user.sub, title || 'Новый чат');
  }

  @Get('sessions/:id/messages')
  async getSessionMessages(@Request() req, @Param('id', ParseIntPipe) id: number) {
    return this.aiService.getSessionMessages(id, req.user.sub);
  }

  @Delete('sessions/:id')
  async deleteSession(@Request() req, @Param('id', ParseIntPipe) id: number) {
    return this.aiService.deleteSession(id, req.user.sub);
  }

  @Post('chat')
  async chat(@Request() req, @Body() chatRequestDto: ChatRequestDto) {
    return this.aiService.generateResponse(chatRequestDto, req.user.sub);
  }

  @Patch('sessions/:id')
  async renameSession(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body('title') title: string,
  ) {
    return this.aiService.renameSession(id, req.user.sub, title);
  }

  @Patch('sessions/:id/settings')
  async updateSessionSettings(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: {
      clarifierEnabled?: boolean;
      abapEnabled?: boolean;
      sapVersion?: string | null;
      sapLogonEnabled?: boolean;
      sapHost?: string | null;
      sapClient?: string | null;
      sapUsername?: string | null;
      sapPassword?: string | null;
    },
  ) {
    return this.aiService.updateSessionSettings(id, req.user.sub, body);
  }

  @Post('sessions/:id/sap-test')
  async testSapConnection(@Request() req, @Param('id', ParseIntPipe) id: number) {
    return this.aiService.testSapConnection(id, req.user.sub);
  }

  @Post('sessions/:id/sap/diff')
  async getSapDiff(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { objectName: string; objectType: string; newSource: string },
  ) {
    return this.aiService.getSapDiff(id, req.user.sub, body);
  }

  @Post('sessions/:id/sap/write')
  async writeSapObject(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { objectName: string; objectType: string; newSource: string; transportRequest?: string },
  ) {
    return this.aiService.writeSapObject(id, req.user.sub, body);
  }

  @Post('sessions/:id/sap/activate')
  async activateSapObject(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { objectName: string; objectType: string },
  ) {
    return this.aiService.activateSapObject(id, req.user.sub, body);
  }

  // ─── Unit Tests ──────────────────────────────────────────────────────────────

  /**
   * POST /ai/sessions/:id/sap/unit-tests
   * Запускает ABAP Unit тесты для объекта.
   * Вызывается автоматически из SapDiffModal после успешной записи,
   * и вручную из UI по кнопке.
   */
  @Post('sessions/:id/sap/unit-tests')
  async runUnitTests(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { objectName: string; objectType?: string },
  ) {
    return this.aiService.runUnitTests(id, req.user.sub, body);
  }

  // ─── Where-Used ──────────────────────────────────────────────────────────────

  /**
   * GET /ai/sessions/:id/sap/where-used?objectName=ZCL_MY&objectType=CLAS
   * Возвращает список объектов, использующих данный ABAP-объект.
   * Вызывается при открытии diff-модала (перед применением изменений).
   */
  @Get('sessions/:id/sap/where-used')
  async getWhereUsed(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Query('objectName') objectName: string,
    @Query('objectType') objectType: string = 'CLAS',
    @Query('maxResults') maxResults: string = '30',
  ) {
    return this.aiService.getWhereUsed(id, req.user.sub, {
      objectName,
      objectType,
      maxResults: parseInt(maxResults, 10),
    });
  }

  // ─── Monitor ─────────────────────────────────────────────────────────────────

  /**
   * GET /ai/sessions/:id/sap/monitor?hours=1&jobUser=
   * Возвращает данные мониторинга SAP: SM21 + ST22 + SM37.
   */
  @Get('sessions/:id/sap/monitor')
  async getSapMonitor(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Query('hours') hours: string = '1',
    @Query('jobUser') jobUser: string = '',
  ) {
    return this.aiService.getSapMonitor(id, req.user.sub, {
      hoursBack: parseFloat(hours),
      jobUser,
    });
  }

  // ─── CTS ─────────────────────────────────────────────────────────────────────

  @Get('status')
  async getAiStatus() {
    return this.aiService.checkGeminiConnection();
  }

  @Get('models')
  async getModels() {
    return this.aiService.getGeminiModels();
  }

  @Get('sessions/:id/cts/requests')
  async getUserTransportRequests(@Request() req, @Param('id', ParseIntPipe) id: number) {
    return this.aiService.getUserTransportRequests(id, req.user.sub);
  }

  @Get('sessions/:id/cts/requests/:requestNumber')
  async getTransportRequest(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Param('requestNumber') requestNumber: string,
  ) {
    return this.aiService.getTransportRequest(id, req.user.sub, requestNumber);
  }

  @Post('sessions/:id/cts/requests')
  async createTransportRequest(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
    @Body() body: { description: string; target?: string },
  ) {
    return this.aiService.createTransportRequest(id, req.user.sub, body);
  }

  @Get('deepseek/models')
  async getDeepSeekModels() {
    return [
      {
        name: 'deepseek-chat',
        displayName: 'DeepSeek Chat (Быстрый)',
        description: 'DeepSeek-V3.2 — быстрая модель для повседневных задач',
        inputTokenLimit: 131072,
        outputTokenLimit: 8192,
      },
      {
        name: 'deepseek-reasoner',
        displayName: 'DeepSeek Reasoner (Эксперт)',
        description: 'DeepSeek-R1 — режим глубокого мышления для сложных задач',
        inputTokenLimit: 131072,
        outputTokenLimit: 32768,
      },
    ];
  }

  @Post('sessions/:id/share')
  async createShareLink(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.aiService.createShareLink(id, req.user.sub);
  }

  @Post('sessions/join/:token')
  async joinSharedSession(
    @Request() req,
    @Param('token') token: string,
  ) {
    return this.aiService.joinSharedSession(token, req.user.sub);
  }

  @Delete('sessions/:id/leave')
  async leaveSharedSession(
    @Request() req,
    @Param('id', ParseIntPipe) id: number,
  ) {
    return this.aiService.leaveSharedSession(id, req.user.sub);
  }
}