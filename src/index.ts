/**
 * Insurance VoIP Middleware - Main Entry Point
 * Connects VoIP providers to Insurance AMS platforms
 */

import express, { Request, Response, NextFunction } from 'express';
import { createDatabasePool, initializeSchema } from './config/database';
import { logger } from './config/logger';

// Services
import { WebhookIngestionService } from './services/webhook/WebhookIngestionService';
import { CTIService } from './services/cti/CTIService';
import { CTIGateway } from './services/cti/CTIGateway';
import { RecordingService } from './services/recording/RecordingService';
import { TranscriptionService } from './services/recording/TranscriptionService';
import { SMSService } from './services/sms/SMSService';

// Core
import { CredentialStore } from './core/auth/CredentialStore';
import { TokenManager } from './core/auth/TokenManager';

// VoIP Adapters
import { ZoomPhoneAdapter } from './adapters/voip/zoom/ZoomPhoneAdapter';
import { GoToConnectAdapter } from './adapters/voip/goto/GoToConnectAdapter';

// AMS Adapters
import { AppliedEpicAdapter } from './adapters/ams/epic/AppliedEpicAdapter';
import { HawksoftAdapter } from './adapters/ams/hawksoft/HawksoftAdapter';
import { AMS360Adapter } from './adapters/ams/ams360/AMS360Adapter';
import { EZLynxAdapter } from './adapters/ams/ezlynx/EZLynxAdapter';

// ============================================
// Configuration
// ============================================

interface AppConfig {
  port: number;
  ctiPort: number;
  databaseUrl: string;
  redisUrl: string;
  sqsQueueUrl: string;
  s3Bucket: string;
  awsRegion: string;
}

function loadConfig(): AppConfig {
  return {
    port: parseInt(process.env.PORT || '3000', 10),
    ctiPort: parseInt(process.env.CTI_PORT || '3001', 10),
    databaseUrl: process.env.DATABASE_URL || 'postgresql://localhost:5432/voip_middleware',
    redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
    sqsQueueUrl: process.env.SQS_QUEUE_URL || '',
    s3Bucket: process.env.S3_BUCKET || 'voip-middleware-recordings',
    awsRegion: process.env.AWS_REGION || 'us-east-1',
  };
}

// ============================================
// Application Bootstrap
// ============================================

class Application {
  private config: AppConfig;
  private app: express.Application;
  private credentialStore: CredentialStore;
  private tokenManager: TokenManager;

  // Services
  private webhookService!: WebhookIngestionService;
  private ctiService!: CTIService;
  private ctiGateway!: CTIGateway;
  private recordingService!: RecordingService;
  private transcriptionService!: TranscriptionService;
  private smsService!: SMSService;

  constructor(config: AppConfig) {
    this.config = config;
    this.app = express();
    this.credentialStore = new CredentialStore(config.awsRegion);
    this.tokenManager = new TokenManager(this.credentialStore);

    this.setupMiddleware();
    this.setupRoutes();
  }

  async initialize(): Promise<void> {
    logger.info('Initializing application');

    // Initialize database
    const db = await createDatabasePool({
      connectionString: this.config.databaseUrl,
    });
    await initializeSchema(db);

    // Initialize services
    this.webhookService = new WebhookIngestionService({
      sqsQueueUrl: this.config.sqsQueueUrl,
      redisUrl: this.config.redisUrl,
      region: this.config.awsRegion,
    });

    this.ctiService = new CTIService({
      redisUrl: this.config.redisUrl,
    });

    this.ctiGateway = new CTIGateway({
      port: this.config.ctiPort,
      redisUrl: this.config.redisUrl,
    });

    this.recordingService = new RecordingService({
      s3Bucket: this.config.s3Bucket,
      s3Region: this.config.awsRegion,
      databaseUrl: this.config.databaseUrl,
    });

    this.transcriptionService = new TranscriptionService({
      databaseUrl: this.config.databaseUrl,
    });

    this.smsService = new SMSService(
      {
        databaseUrl: this.config.databaseUrl,
        redisUrl: this.config.redisUrl,
      },
      this.ctiService
    );

    logger.info('Services initialized');
  }

  private setupMiddleware(): void {
    // Raw body for webhook signature validation
    this.app.use('/webhooks', express.raw({ type: '*/*' }));

    // JSON for other routes
    this.app.use(express.json());

    // Request logging
    this.app.use((req: Request, _res: Response, next: NextFunction) => {
      logger.debug('Request', {
        method: req.method,
        path: req.path,
        query: req.query,
      });
      next();
    });
  }

  private setupRoutes(): void {
    // Health check
    this.app.get('/health', (_req: Request, res: Response) => {
      res.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        connections: {
          cti: this.ctiGateway?.getConnectionCount() || 0,
        },
      });
    });

    // Webhook endpoints
    this.app.post(
      '/webhooks/:provider/:tenantId',
      async (req: Request, res: Response) => {
        const { provider, tenantId } = req.params;

        const result = await this.webhookService.processWebhook({
          provider: provider as 'zoom' | 'goto',
          tenantId,
          rawBody: req.body.toString(),
          headers: req.headers as Record<string, string>,
        });

        res.status(result.statusCode).json(result.body || { error: result.error });
      }
    );

    // Contact lookup
    this.app.get(
      '/api/v1/contacts/lookup',
      async (req: Request, res: Response) => {
        const tenantId = req.headers['x-tenant-id'] as string;
        const phoneNumber = req.query.phone as string;

        if (!tenantId || !phoneNumber) {
          res.status(400).json({ error: 'Missing tenantId or phone' });
          return;
        }

        const result = await this.ctiService.lookupContact(tenantId, phoneNumber);
        res.json(result);
      }
    );

    // SMS endpoints
    this.app.post('/api/v1/sms/send', async (req: Request, res: Response) => {
      const tenantId = req.headers['x-tenant-id'] as string;
      const { to, message, agentId, contactId, contactSource } = req.body;

      if (!tenantId || !to || !message) {
        res.status(400).json({ error: 'Missing required fields' });
        return;
      }

      try {
        const sms = await this.smsService.sendSMS(tenantId, to, message, {
          agentId,
          contactId,
          contactSource,
        });
        res.json(sms);
      } catch (error) {
        logger.error('SMS send failed', { error });
        res.status(500).json({
          error: error instanceof Error ? error.message : 'Send failed',
        });
      }
    });

    this.app.get('/api/v1/sms/history', async (req: Request, res: Response) => {
      const tenantId = req.headers['x-tenant-id'] as string;
      const { phone, contactId, limit, offset } = req.query;

      if (!tenantId) {
        res.status(400).json({ error: 'Missing tenantId' });
        return;
      }

      const result = await this.smsService.getSMSHistory(tenantId, {
        phoneNumber: phone as string,
        contactId: contactId as string,
        limit: limit ? parseInt(limit as string, 10) : undefined,
        offset: offset ? parseInt(offset as string, 10) : undefined,
      });

      res.json(result);
    });

    this.app.get(
      '/api/v1/sms/conversation/:phoneNumber',
      async (req: Request, res: Response) => {
        const tenantId = req.headers['x-tenant-id'] as string;
        const { phoneNumber } = req.params;
        const { limit } = req.query;

        if (!tenantId) {
          res.status(400).json({ error: 'Missing tenantId' });
          return;
        }

        const messages = await this.smsService.getConversation(
          tenantId,
          phoneNumber,
          { limit: limit ? parseInt(limit as string, 10) : undefined }
        );

        res.json({ messages });
      }
    );

    // Recording endpoints
    this.app.get(
      '/api/v1/recordings/:recordingId/url',
      async (req: Request, res: Response) => {
        const tenantId = req.headers['x-tenant-id'] as string;
        const { recordingId } = req.params;

        if (!tenantId) {
          res.status(400).json({ error: 'Missing tenantId' });
          return;
        }

        const url = await this.recordingService.getRecordingUrl(
          tenantId,
          recordingId
        );

        if (!url) {
          res.status(404).json({ error: 'Recording not found' });
          return;
        }

        res.json({ url });
      }
    );

    // Transcription endpoints
    this.app.get(
      '/api/v1/transcriptions/:transcriptionId',
      async (req: Request, res: Response) => {
        const { transcriptionId } = req.params;

        const transcription =
          await this.transcriptionService.getTranscription(transcriptionId);

        if (!transcription) {
          res.status(404).json({ error: 'Transcription not found' });
          return;
        }

        res.json(transcription);
      }
    );

    // Error handler
    this.app.use(
      (err: Error, _req: Request, res: Response, _next: NextFunction) => {
        logger.error('Unhandled error', { error: err.message, stack: err.stack });
        res.status(500).json({ error: 'Internal server error' });
      }
    );
  }

  async registerTenant(
    tenantId: string,
    config: {
      voipProvider: 'zoom' | 'goto';
      amsProviders: Array<'applied_epic' | 'hawksoft' | 'ams360' | 'ezlynx'>;
    }
  ): Promise<void> {
    logger.info('Registering tenant', { tenantId, config });

    // Create VoIP adapter
    if (config.voipProvider === 'zoom') {
      const adapter = new ZoomPhoneAdapter({
        tenantId,
        credentialStore: this.credentialStore,
        tokenManager: this.tokenManager,
      });
      this.webhookService.registerZoomAdapter(tenantId, adapter);
      this.recordingService.registerZoomAdapter(tenantId, adapter);
      this.transcriptionService.registerZoomAdapter(tenantId, adapter);
    } else if (config.voipProvider === 'goto') {
      const adapter = new GoToConnectAdapter({
        tenantId,
        credentialStore: this.credentialStore,
        tokenManager: this.tokenManager,
      });
      this.webhookService.registerGoToAdapter(tenantId, adapter);
      this.recordingService.registerGoToAdapter(tenantId, adapter);
      this.transcriptionService.registerGoToAdapter(tenantId, adapter);
    }

    // Create AMS adapters
    const amsAdapters: Record<string, unknown> = {};

    for (const provider of config.amsProviders) {
      if (provider === 'applied_epic') {
        amsAdapters.appliedEpic = new AppliedEpicAdapter({
          tenantId,
          credentialStore: this.credentialStore,
        });
      } else if (provider === 'hawksoft') {
        amsAdapters.hawksoft = new HawksoftAdapter({
          tenantId,
          credentialStore: this.credentialStore,
        });
      } else if (provider === 'ams360') {
        amsAdapters.ams360 = new AMS360Adapter({
          tenantId,
          credentialStore: this.credentialStore,
        });
      } else if (provider === 'ezlynx') {
        amsAdapters.ezlynx = new EZLynxAdapter({
          tenantId,
          credentialStore: this.credentialStore,
        });
      }
    }

    this.ctiService.registerAdapters(tenantId, amsAdapters);
  }

  start(): void {
    this.app.listen(this.config.port, () => {
      logger.info('HTTP server started', { port: this.config.port });
    });
  }

  async shutdown(): Promise<void> {
    logger.info('Shutting down application');

    await Promise.all([
      this.webhookService?.shutdown(),
      this.ctiService?.shutdown(),
      this.ctiGateway?.shutdown(),
      this.recordingService?.shutdown(),
      this.transcriptionService?.shutdown(),
      this.smsService?.shutdown(),
    ]);

    logger.info('Application shut down');
  }
}

// ============================================
// Main
// ============================================

async function main(): Promise<void> {
  const config = loadConfig();
  const app = new Application(config);

  // Graceful shutdown
  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received');
    await app.shutdown();
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    logger.info('SIGINT received');
    await app.shutdown();
    process.exit(0);
  });

  try {
    await app.initialize();
    app.start();

    logger.info('Insurance VoIP Middleware started', {
      port: config.port,
      ctiPort: config.ctiPort,
    });
  } catch (error) {
    logger.error('Failed to start application', { error });
    process.exit(1);
  }
}

main();

export { Application };
