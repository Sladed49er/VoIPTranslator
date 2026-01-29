/**
 * CTI Gateway - WebSocket server for real-time screen pop delivery
 * Handles client connections, authentication, and message routing
 */

import { WebSocket, WebSocketServer, RawData } from 'ws';
import { IncomingMessage } from 'http';
import Redis from 'ioredis';
import { ScreenPopData } from '../../models/canonical';
import { logger } from '../../config/logger';
import { v4 as uuidv4 } from 'uuid';

// ============================================
// Types
// ============================================

export interface CTIGatewayConfig {
  port: number;
  redisUrl: string;
  heartbeatIntervalMs?: number;
  connectionTimeoutMs?: number;
}

interface ClientConnection {
  id: string;
  ws: WebSocket;
  tenantId: string;
  agentId: string;
  connectedAt: Date;
  lastHeartbeat: Date;
}

interface ClientMessage {
  type: string;
  payload?: unknown;
}

interface AuthenticatePayload {
  token: string;
  tenantId: string;
  agentId: string;
}

// ============================================
// Gateway
// ============================================

export class CTIGateway {
  private wss: WebSocketServer;
  private redis: Redis;
  private subscriber: Redis;
  private connections: Map<string, ClientConnection> = new Map();
  private tenantConnections: Map<string, Set<string>> = new Map();
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private config: Required<CTIGatewayConfig>;

  constructor(config: CTIGatewayConfig) {
    this.config = {
      heartbeatIntervalMs: 30000,
      connectionTimeoutMs: 60000,
      ...config,
    };

    this.redis = new Redis(config.redisUrl);
    this.subscriber = new Redis(config.redisUrl);

    this.wss = new WebSocketServer({ port: config.port });
    this.setupWebSocketServer();
    this.setupRedisSubscriber();
    this.startHeartbeat();

    logger.info('CTI Gateway started', { port: config.port });
  }

  // ============================================
  // WebSocket Server Setup
  // ============================================

  private setupWebSocketServer(): void {
    this.wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
      const connectionId = uuidv4();
      logger.debug('New WebSocket connection', { connectionId });

      // Set up connection timeout for authentication
      const authTimeout = setTimeout(() => {
        if (!this.connections.has(connectionId)) {
          logger.warn('Connection authentication timeout', { connectionId });
          ws.close(4001, 'Authentication timeout');
        }
      }, 10000);

      ws.on('message', (data: RawData) => {
        this.handleMessage(connectionId, ws, data, authTimeout);
      });

      ws.on('close', () => {
        clearTimeout(authTimeout);
        this.handleDisconnect(connectionId);
      });

      ws.on('error', (error) => {
        logger.error('WebSocket error', { connectionId, error: error.message });
        this.handleDisconnect(connectionId);
      });

      // Send welcome message
      this.sendToClient(ws, {
        type: 'welcome',
        payload: { connectionId, requiresAuth: true },
      });
    });
  }

  private handleMessage(
    connectionId: string,
    ws: WebSocket,
    data: RawData,
    authTimeout: NodeJS.Timeout
  ): void {
    let message: ClientMessage;

    try {
      message = JSON.parse(data.toString());
    } catch {
      this.sendToClient(ws, {
        type: 'error',
        payload: { message: 'Invalid JSON' },
      });
      return;
    }

    switch (message.type) {
      case 'authenticate':
        clearTimeout(authTimeout);
        this.handleAuthenticate(connectionId, ws, message.payload as AuthenticatePayload);
        break;

      case 'heartbeat':
        this.handleHeartbeat(connectionId);
        break;

      case 'click_to_dial':
        this.handleClickToDial(connectionId, message.payload);
        break;

      default:
        logger.debug('Unknown message type', { connectionId, type: message.type });
    }
  }

  // ============================================
  // Authentication
  // ============================================

  private async handleAuthenticate(
    connectionId: string,
    ws: WebSocket,
    payload: AuthenticatePayload
  ): Promise<void> {
    const { token, tenantId, agentId } = payload;

    // Validate token (implement your token validation logic)
    const isValid = await this.validateToken(token, tenantId, agentId);

    if (!isValid) {
      this.sendToClient(ws, {
        type: 'auth_failed',
        payload: { message: 'Invalid token' },
      });
      ws.close(4002, 'Authentication failed');
      return;
    }

    // Register connection
    const connection: ClientConnection = {
      id: connectionId,
      ws,
      tenantId,
      agentId,
      connectedAt: new Date(),
      lastHeartbeat: new Date(),
    };

    this.connections.set(connectionId, connection);

    // Add to tenant connections
    if (!this.tenantConnections.has(tenantId)) {
      this.tenantConnections.set(tenantId, new Set());
    }
    this.tenantConnections.get(tenantId)!.add(connectionId);

    // Subscribe to tenant's screen pop channel if first connection
    if (this.tenantConnections.get(tenantId)!.size === 1) {
      await this.subscriber.subscribe(`screenpop:${tenantId}`);
      await this.subscriber.subscribe(`clicktodial:${tenantId}`);
    }

    logger.info('Client authenticated', { connectionId, tenantId, agentId });

    this.sendToClient(ws, {
      type: 'authenticated',
      payload: { connectionId, tenantId, agentId },
    });
  }

  private async validateToken(
    token: string,
    tenantId: string,
    agentId: string
  ): Promise<boolean> {
    // Check token in Redis
    const storedToken = await this.redis.get(`auth:token:${tenantId}:${agentId}`);
    return storedToken === token;
  }

  // ============================================
  // Redis Subscriber
  // ============================================

  private setupRedisSubscriber(): void {
    this.subscriber.on('message', (channel: string, message: string) => {
      this.handleRedisMessage(channel, message);
    });
  }

  private handleRedisMessage(channel: string, message: string): void {
    const parts = channel.split(':');
    const eventType = parts[0];
    const tenantId = parts[1];

    if (eventType === 'screenpop') {
      this.broadcastScreenPop(tenantId, message);
    } else if (eventType === 'clicktodial') {
      // Click-to-dial acknowledgment
      this.broadcastClickToDialAck(tenantId, message);
    }
  }

  // ============================================
  // Screen Pop Broadcasting
  // ============================================

  private broadcastScreenPop(tenantId: string, message: string): void {
    const connectionIds = this.tenantConnections.get(tenantId);
    if (!connectionIds || connectionIds.size === 0) return;

    let screenPopData: ScreenPopData;
    try {
      screenPopData = JSON.parse(message);
    } catch {
      logger.error('Invalid screen pop data', { tenantId });
      return;
    }

    const payload = {
      type: 'screen_pop',
      payload: screenPopData,
    };

    let delivered = 0;
    for (const connectionId of connectionIds) {
      const connection = this.connections.get(connectionId);
      if (connection && connection.ws.readyState === WebSocket.OPEN) {
        this.sendToClient(connection.ws, payload);
        delivered++;
      }
    }

    logger.info('Screen pop broadcast', {
      tenantId,
      callId: screenPopData.callEventId,
      connections: connectionIds.size,
      delivered,
    });
  }

  private broadcastClickToDialAck(tenantId: string, message: string): void {
    const connectionIds = this.tenantConnections.get(tenantId);
    if (!connectionIds) return;

    let data: unknown;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    const payload = {
      type: 'click_to_dial_ack',
      payload: data,
    };

    for (const connectionId of connectionIds) {
      const connection = this.connections.get(connectionId);
      if (
        connection &&
        connection.ws.readyState === WebSocket.OPEN &&
        (data as { agentId?: string }).agentId === connection.agentId
      ) {
        this.sendToClient(connection.ws, payload);
      }
    }
  }

  // ============================================
  // Click-to-Dial
  // ============================================

  private async handleClickToDial(
    connectionId: string,
    payload: unknown
  ): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    const { phoneNumber, contactId } = payload as {
      phoneNumber: string;
      contactId?: string;
    };

    // Publish click-to-dial request
    await this.redis.publish(
      `clicktodial:request:${connection.tenantId}`,
      JSON.stringify({
        agentId: connection.agentId,
        phoneNumber,
        contactId,
        timestamp: new Date().toISOString(),
      })
    );

    logger.info('Click-to-dial request', {
      tenantId: connection.tenantId,
      agentId: connection.agentId,
      phoneNumber,
    });
  }

  // ============================================
  // Heartbeat
  // ============================================

  private handleHeartbeat(connectionId: string): void {
    const connection = this.connections.get(connectionId);
    if (connection) {
      connection.lastHeartbeat = new Date();
      this.sendToClient(connection.ws, { type: 'heartbeat_ack' });
    }
  }

  private startHeartbeat(): void {
    this.heartbeatInterval = setInterval(() => {
      const now = Date.now();

      for (const [connectionId, connection] of this.connections) {
        const lastHeartbeat = connection.lastHeartbeat.getTime();

        if (now - lastHeartbeat > this.config.connectionTimeoutMs) {
          logger.warn('Connection heartbeat timeout', { connectionId });
          connection.ws.close(4003, 'Heartbeat timeout');
          this.handleDisconnect(connectionId);
        }
      }
    }, this.config.heartbeatIntervalMs);
  }

  // ============================================
  // Disconnect Handling
  // ============================================

  private async handleDisconnect(connectionId: string): Promise<void> {
    const connection = this.connections.get(connectionId);
    if (!connection) return;

    const { tenantId, agentId } = connection;

    // Remove from connections
    this.connections.delete(connectionId);

    // Remove from tenant connections
    const tenantConns = this.tenantConnections.get(tenantId);
    if (tenantConns) {
      tenantConns.delete(connectionId);

      // Unsubscribe if no more connections for tenant
      if (tenantConns.size === 0) {
        this.tenantConnections.delete(tenantId);
        await this.subscriber.unsubscribe(`screenpop:${tenantId}`);
        await this.subscriber.unsubscribe(`clicktodial:${tenantId}`);
      }
    }

    logger.info('Client disconnected', { connectionId, tenantId, agentId });
  }

  // ============================================
  // Utilities
  // ============================================

  private sendToClient(ws: WebSocket, message: unknown): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  }

  getConnectionCount(): number {
    return this.connections.size;
  }

  getTenantConnectionCount(tenantId: string): number {
    return this.tenantConnections.get(tenantId)?.size || 0;
  }

  // ============================================
  // Shutdown
  // ============================================

  async shutdown(): Promise<void> {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }

    // Close all connections
    for (const connection of this.connections.values()) {
      connection.ws.close(1001, 'Server shutting down');
    }

    this.wss.close();
    await this.redis.quit();
    await this.subscriber.quit();

    logger.info('CTI Gateway shut down');
  }
}
