import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { Implementation, isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import {
  mcpAuthRouter,
  getOAuthProtectedResourceMetadataUrl,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { randomUUID } from 'node:crypto';
import express, { Request, Response, RequestHandler } from 'express';
import path from 'path';
import { WhatsAppOAuthProvider } from './auth/oauth-provider.js';
import { createLinkRouter } from './auth/link-page.js';
import type { WhatsAppBackend } from './services/backend.js';
import { createWhatsAppBackend } from './services/backend-factory.js';
import { log } from './utils/logger.js';
import { BrowserProcessManager } from './utils/browser-process-manager.js';
// Import tool registration functions
import { registerContactTools } from './tools/contacts.js';
import { registerChatTools } from './tools/chats.js';
import { registerMessageTools } from './tools/messages.js';
import { registerMediaTools } from './tools/media.js';
import { registerAuthTools } from './tools/auth.js';
import { CampaignStore } from './services/campaigns.js';
import { registerCampaignTools } from './tools/campaigns.js';
import { registerCatalogTools } from './tools/catalog.js';
import { AuctionSweepMonitor } from './services/auction-monitor.js';
import { CleaningPhotoMonitor, cleaningMonitorFromEnv } from './services/cleaning-photo-monitor.js';
import { CleaningScheduleMonitor, cleaningScheduleFromEnv } from './services/cleaning-schedule.js';
import { ownerGuard } from './auth/owner.js';
import { campaignRouter } from './auth/campaign-page.js';

const SERVER_INFO: Implementation = {
  name: 'mcp-whatsapp-web',
  version: '1.2.0', // Keep in sync with package.json
};

export type TransportType = 'stdio' | 'http';

export class WhatsAppMcpServer {
  private whatsapp!: WhatsAppBackend;
  private browserProcessManager?: BrowserProcessManager;
  // One transport (each with its own McpServer facade) per Streamable HTTP session.
  // They all share the single WhatsAppService instance and thus the same WhatsApp session.
  private httpTransports: { [sessionId: string]: StreamableHTTPServerTransport } = {};
  private httpServer: ReturnType<express.Express['listen']> | null = null;
  private stopping = false;
  private shutdownPromise?: Promise<void>;
  private campaigns!: CampaignStore;
  private auctionMonitor?: AuctionSweepMonitor;
  private cleaningMonitor?: CleaningPhotoMonitor;
  private cleaningSchedule?: CleaningScheduleMonitor;

  constructor(whatsapp?: WhatsAppBackend) {
    if (whatsapp) this.whatsapp = whatsapp;
  }

  /**
   * Build an McpServer with all tools registered. Stdio uses a single
   * instance; Streamable HTTP creates one per session (an McpServer can only
   * be bound to one transport at a time).
   */
  private createServer(): McpServer {
    const server = new McpServer(SERVER_INFO, {
      capabilities: {
        logging: {},
      },
      instructions: 'This server provides tools to interact with WhatsApp.',
    });

    registerAuthTools(server, this.whatsapp);
    registerContactTools(server, this.whatsapp);
    registerChatTools(server, this.whatsapp);
    registerMessageTools(server, this.whatsapp);
    registerMediaTools(server, this.whatsapp);
    registerCampaignTools(server, this.whatsapp, this.campaigns, process.env.MCP_PUBLIC_URL);
    registerCatalogTools(server);
    if (this.auctionMonitor) server.tool('auction_monitor_status', async () => ({
      content: [{ type: 'text', text: JSON.stringify(this.auctionMonitor!.status()) }],
    }));

    if (this.cleaningMonitor) server.tool('cleaning_monitor_status', async () => ({
      content: [{ type: 'text', text: JSON.stringify(this.cleaningMonitor!.status()) }],
    }));

    if (this.cleaningSchedule) server.tool('cleaning_schedule_status', async () => ({
      content: [{ type: 'text', text: JSON.stringify(this.cleaningSchedule!.status()) }],
    }));

    server.tool('ping', async () => ({
      content: [{ type: 'text', text: 'pong' }],
    }));

    return server;
  }

  async start(transportType: TransportType = 'stdio') {
    if (this.stopping) return;
    const backend = this.whatsapp ?? await createWhatsAppBackend();
    if (this.stopping) {
      await backend.destroy();
      return;
    }
    this.whatsapp = backend;
    this.campaigns = new CampaignStore(path.resolve(process.env.CAMPAIGN_STORE_PATH || 'campaign-data/campaigns.json'));
    if (process.env.AUCTION_MONITOR_ENABLED === 'true') {
      const db = path.resolve(process.env.AUCTION_MONITOR_DB_PATH || path.join(
        process.env.BAILEYS_SESSION_DIR || process.cwd(), 'calmistry-auction-monitor.sqlite'));
      const mode = process.env.AUCTION_MONITOR_MODE === 'live' ? 'live' : 'preview';
      this.auctionMonitor = new AuctionSweepMonitor(this.whatsapp, db, mode,
        process.env.AUCTION_NOTICES_ENABLED === 'true',
        process.env.AUCTION_TEST_REPLIES_ENABLED === 'true',
        process.env.AUCTION_OWNER_REPORT_JID || null);
      this.auctionMonitor.start();
    }
    try {
      this.cleaningMonitor = cleaningMonitorFromEnv(this.whatsapp);
      this.cleaningMonitor?.start();
    } catch {
      log.warn('Cleaning photo monitor could not start; WhatsApp service will continue.');
    }
    try {
      this.cleaningSchedule = cleaningScheduleFromEnv(this.whatsapp);
      this.cleaningSchedule?.start();
    } catch {
      log.warn('Cleaning PIN formatter could not start; WhatsApp service will continue.');
    }
    if (this.whatsapp.backend === 'webjs') {
      this.browserProcessManager = new BrowserProcessManager();
    }
    log.info(`Using WhatsApp backend: ${this.whatsapp.backend}`);
    // Connect the MCP transport first so the server is responsive immediately.
    // The WhatsApp client (browser launch, QR/session restore) initializes in
    // the background; tools report a clear error until it is ready, and
    // get_qr_code becomes usable as soon as a QR code is emitted.
    if (transportType === 'stdio') {
      await this.startStdioTransport();
      // Optionally expose the Streamable HTTP endpoint alongside stdio
      const extraHttpPort = Number(process.env.MCP_HTTP_PORT || 0);
      if (extraHttpPort > 0) {
        await this.startHttpTransport(extraHttpPort);
      }
    } else {
      await this.startHttpTransport(Number(process.env.MCP_HTTP_PORT || process.env.PORT || 3001));
    }

    if (this.stopping) {
      await this.closeTransports();
      return;
    }

    log.info('Initializing WhatsApp client in the background...');
    void (async () => {
      const maxOwnershipRetries = 18;
      for (let attempt = 0; attempt <= maxOwnershipRetries && !this.stopping; attempt++) {
        try {
          // Clean up any orphaned browser processes before starting
          await this.browserProcessManager?.cleanupOrphanedProcesses();
          if (this.stopping) return;

          // Initialize the WhatsApp client
          await this.whatsapp.initialize();
          try {
            await this.whatsapp.ensureReady(30_000);
            const recovery = this.campaigns.recoverAbandonedLock();
            if (recovery.recovered) log.warn(`Recovered stale campaign lock; ${recovery.uncertainDrafts} interrupted drafts quarantined without resending.`);
          } catch (error) {
            log.warn('Campaign recovery deferred: ' + (error instanceof Error ? error.message : String(error)));
          }
          log.info('WhatsApp client initialized successfully.');
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const ownershipConflict = /Baileys session is already in use/i.test(message);
          if (ownershipConflict && attempt < maxOwnershipRetries && !this.stopping) {
            const retryMs = 10_000;
            log.warn(
              `Baileys session is temporarily owned by another process; retrying in ${retryMs / 1000}s ` +
                `(attempt ${attempt + 1}/${maxOwnershipRetries}).`,
            );
            await new Promise(resolve => setTimeout(resolve, retryMs));
            continue;
          }

          // initialize() already logged the full error; one line is enough here
          log.error(
            'Failed to initialize WhatsApp client. The MCP server stays up; ' +
              'check_auth_status and get_qr_code can be used once the issue is resolved. ' +
              message,
          );
          return;
        }
      }
    })();
  }

  private async startStdioTransport() {
    log.info('Starting MCP server with stdio transport...');
    const stdioTransport = new StdioServerTransport();
    stdioTransport.onerror = (error) => {
      log.error('StdioTransport Error:', error);
    };
    const server = this.createServer();
    await server.connect(stdioTransport);
    // When the MCP client disconnects (stdin closed), nothing can ever reach
    // this process over stdio again - shut down cleanly so the browser is
    // released and no zombie process keeps the WhatsApp session dir locked.
    // (The SDK's stdio transport only listens for 'data'/'error', so it never
    // notices stdin ending; watch it ourselves. This intentionally also ends
    // dual-mode stdio+HTTP processes: the spawning client owns the lifecycle.)
    const shutdownOnStdinClose = (event: string) => () => {
      log.warn(`stdin ${event}: MCP client disconnected, shutting down.`);
      process.emit('SIGTERM' as 'disconnect');
    };
    process.stdin.once('end', shutdownOnStdinClose('end'));
    process.stdin.once('close', shutdownOnStdinClose('close'));
    log.info('MCP server connected via stdio.');
  }

  /**
   * Streamable HTTP transport (MCP spec 2025-03-26). Clients POST JSON-RPC to
   * /mcp; the first initialize request opens a session identified by the
   * mcp-session-id header. GET /mcp opens the optional server-to-client SSE
   * stream, DELETE /mcp terminates the session.
   */
  private async startHttpTransport(port: number) {
    log.info(`Starting MCP server with Streamable HTTP transport on port ${port}...`);
    const app = express();
    // One trusted Render edge proxy; keep express-rate-limit from rejecting its forwarded IP header.
    app.set('trust proxy', 1);
    app.use(express.json({ limit: '10mb' }));

    // Bind to localhost only by default: the endpoint exposes a personal
    // WhatsApp session. Enable MCP_OAUTH=true to require OAuth bearer tokens.
    const host = process.env.MCP_HTTP_HOST || '127.0.0.1';
    const publicUrl = process.env.MCP_PUBLIC_URL;
    const remoteBindAllowed = host === '0.0.0.0' && Boolean(publicUrl) && process.env.MCP_OAUTH === 'true';
    if (!['127.0.0.1', '::1', 'localhost'].includes(host) && !remoteBindAllowed) {
      throw new Error('Remote bind requires 0.0.0.0, MCP_PUBLIC_URL and MCP_OAUTH=true.');
    }
    if (process.env.MCP_OAUTH !== 'true') throw new Error('HTTP transport requires MCP_OAUTH=true and owner authentication.');
    if (publicUrl && (new URL(publicUrl).protocol !== 'https:' || process.env.MCP_OAUTH !== 'true')) throw new Error('Remote MCP requires HTTPS and OAuth.');

    // Optional OAuth layer: the server acts as its own authorization server,
    // and the "consent screen" is the WhatsApp QR / pairing-code page.
    const guards: RequestHandler[] = [];
    if (process.env.MCP_OAUTH === 'true') {
      const issuerUrl = new URL(publicUrl || `http://${host === '::1' ? '[::1]' : host}:${port}`);
      const owner = ownerGuard(process.env.MCP_OWNER_SECRET || '');
      app.use(['/authorize', '/oauth/link', '/campaigns'], owner);
      app.use('/campaigns', campaignRouter(this.campaigns, issuerUrl.origin));
      const mcpUrl = new URL('/mcp', issuerUrl);
      const provider = new WhatsAppOAuthProvider(
        this.whatsapp,
        this.whatsapp.backend === 'baileys'
          ? path.resolve(process.env.BAILEYS_SESSION_DIR || path.join(process.cwd(), 'baileys-sessions'), 'oauth-store.json')
          : path.join(process.cwd(), '.oauth-store.json'),
      );
      // Unlinking WhatsApp (logout / auth failure) revokes all tokens, so
      // clients get a 401 and automatically re-run the browser flow.
      this.whatsapp.onSessionInvalidated(() => provider.revokeAllTokens());

      app.use(
        mcpAuthRouter({
          provider,
          issuerUrl,
          resourceServerUrl: mcpUrl,
          resourceName: 'WhatsApp MCP Server',
        }),
      );
      app.use('/oauth/link', createLinkRouter(provider, this.whatsapp, issuerUrl.origin));
      guards.push(
        requireBearerAuth({
          verifier: provider,
          resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
        }),
      );
      log.info('OAuth authorization enabled: /mcp requires a bearer token.');
    }

    app.post('/mcp', ...guards, async (req: Request, res: Response) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;

      try {
        let transport: StreamableHTTPServerTransport;

        if (sessionId && this.httpTransports[sessionId]) {
          transport = this.httpTransports[sessionId];
        } else if (!sessionId && isInitializeRequest(req.body)) {
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (sid: string) => {
              log.info(`Streamable HTTP session initialized: ${sid}`);
              this.httpTransports[sid] = transport;
            },
          });
          transport.onclose = () => {
            if (transport.sessionId && this.httpTransports[transport.sessionId]) {
              log.info(`Streamable HTTP session closed: ${transport.sessionId}`);
              delete this.httpTransports[transport.sessionId];
            }
          };
          await this.createServer().connect(transport);
        } else {
          res.status(400).json({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Bad Request: no valid session ID provided' },
            id: null,
          });
          return;
        }

        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        log.error('Error handling MCP HTTP request:', error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: '2.0',
            error: { code: -32603, message: 'Internal server error' },
            id: null,
          });
        }
      }
    });

    // GET (SSE notification stream) and DELETE (session termination) share the same lookup
    const handleSessionRequest = async (req: Request, res: Response) => {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      const transport = sessionId ? this.httpTransports[sessionId] : undefined;
      if (!transport) {
        res.status(400).send('Invalid or missing mcp-session-id header');
        return;
      }
      try {
        await transport.handleRequest(req, res);
      } catch (error) {
        log.error(`Error handling ${req.method} /mcp for session ${sessionId}:`, error);
        if (!res.headersSent) {
          res.status(500).send('Internal server error');
        }
      }
    };
    app.get('/mcp', ...guards, handleSessionRequest);
    app.delete('/mcp', ...guards, handleSessionRequest);

    return new Promise<void>((resolve, reject) => {
      this.httpServer = app.listen(port, host, () => {
        log.info(`Streamable HTTP endpoint listening on http://${host}:${port}/mcp`);
        resolve();
      });
      this.httpServer.on('error', (error: Error) => {
        log.error('HTTP server failed to start:', error);
        reject(error);
      });
    });
  }

  /**
   * Gracefully shutdown the server and clean up resources
   * @returns A promise that resolves when shutdown is complete
   */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.shutdownPromise ??= this.doShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    log.info('Shutting down WhatsApp MCP Server...');
    try {
      // Close the active driver and flush its persistent session state.
      this.auctionMonitor?.stop();
      this.auctionMonitor = undefined;
      this.cleaningMonitor?.stop();
      this.cleaningMonitor = undefined;
      this.cleaningSchedule?.stop();
      this.cleaningSchedule = undefined;
      await this.whatsapp?.destroy();
    } finally {
      await this.closeTransports();
      // Final check for any orphaned processes that might have been missed
      try {
        await this.browserProcessManager?.cleanupOrphanedProcesses();
      } catch (cleanupError) {
        log.warn('Error during final browser process cleanup:', cleanupError);
        // Continue with shutdown even if cleanup fails
      }

    }
    log.info('Server shutdown completed successfully');
  }

  private async closeTransports(): Promise<void> {
    for (const sessionId of Object.keys(this.httpTransports)) {
      try {
        await this.httpTransports[sessionId]?.close();
      } catch (error) {
        log.warn(`Error closing HTTP session ${sessionId}:`, error);
      }
      delete this.httpTransports[sessionId];
    }
    const httpServer = this.httpServer;
    this.httpServer = null;
    if (httpServer) {
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    }
  }
}
