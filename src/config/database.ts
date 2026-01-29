/**
 * Database configuration and schema setup
 */

import { Pool } from 'pg';
import { logger } from './logger';

export interface DatabaseConfig {
  connectionString: string;
  maxConnections?: number;
  idleTimeoutMs?: number;
}

export async function createDatabasePool(config: DatabaseConfig): Promise<Pool> {
  const pool = new Pool({
    connectionString: config.connectionString,
    max: config.maxConnections || 20,
    idleTimeoutMillis: config.idleTimeoutMs || 30000,
  });

  // Test connection
  try {
    const client = await pool.connect();
    await client.query('SELECT NOW()');
    client.release();
    logger.info('Database connection established');
  } catch (error) {
    logger.error('Database connection failed', { error });
    throw error;
  }

  return pool;
}

export async function initializeSchema(pool: Pool): Promise<void> {
  logger.info('Initializing database schema');

  const schema = `
    -- Tenants table
    CREATE TABLE IF NOT EXISTS tenants (
      id UUID PRIMARY KEY,
      name VARCHAR(255) NOT NULL,
      voip_provider VARCHAR(50) NOT NULL,
      voip_credentials_secret_id VARCHAR(500),
      settings JSONB NOT NULL DEFAULT '{}',
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    -- AMS configurations per tenant
    CREATE TABLE IF NOT EXISTS ams_configurations (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
      provider VARCHAR(50) NOT NULL,
      credentials_secret_id VARCHAR(500),
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_primary BOOLEAN NOT NULL DEFAULT false,
      settings JSONB,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      UNIQUE(tenant_id, provider)
    );

    -- Call events
    CREATE TABLE IF NOT EXISTS call_events (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      provider VARCHAR(50) NOT NULL,
      provider_id VARCHAR(255) NOT NULL,
      direction VARCHAR(20) NOT NULL,
      status VARCHAR(50) NOT NULL,
      from_number VARCHAR(50) NOT NULL,
      to_number VARCHAR(50) NOT NULL,
      agent_id VARCHAR(255),
      agent_name VARCHAR(255),
      agent_extension VARCHAR(50),
      start_time TIMESTAMP WITH TIME ZONE NOT NULL,
      end_time TIMESTAMP WITH TIME ZONE,
      duration INTEGER,
      ring_duration INTEGER,
      recording_id UUID,
      transcription_id UUID,
      matched_contact_id VARCHAR(255),
      matched_contact_source VARCHAR(50),
      queue_name VARCHAR(255),
      disposition_code VARCHAR(100),
      notes TEXT,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_call_events_tenant_time
      ON call_events(tenant_id, start_time DESC);
    CREATE INDEX IF NOT EXISTS idx_call_events_from_number
      ON call_events(from_number);
    CREATE INDEX IF NOT EXISTS idx_call_events_to_number
      ON call_events(to_number);
    CREATE INDEX IF NOT EXISTS idx_call_events_provider_id
      ON call_events(provider, provider_id);

    -- Recordings
    CREATE TABLE IF NOT EXISTS recordings (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      provider VARCHAR(50) NOT NULL,
      provider_id VARCHAR(255) NOT NULL,
      call_event_id VARCHAR(255) NOT NULL,
      storage_provider VARCHAR(50) NOT NULL DEFAULT 's3',
      storage_path VARCHAR(1000),
      duration_seconds INTEGER NOT NULL DEFAULT 0,
      file_size_bytes BIGINT NOT NULL DEFAULT 0,
      mime_type VARCHAR(100) NOT NULL DEFAULT 'audio/mpeg',
      status VARCHAR(50) NOT NULL DEFAULT 'pending',
      transcription_id UUID,
      recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
      downloaded_at TIMESTAMP WITH TIME ZONE,
      processed_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_recordings_tenant
      ON recordings(tenant_id);
    CREATE INDEX IF NOT EXISTS idx_recordings_call_event
      ON recordings(call_event_id);
    CREATE INDEX IF NOT EXISTS idx_recordings_status
      ON recordings(status) WHERE status != 'completed';

    -- Transcriptions
    CREATE TABLE IF NOT EXISTS transcriptions (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      recording_id UUID NOT NULL REFERENCES recordings(id),
      provider VARCHAR(50) NOT NULL,
      provider_id VARCHAR(255),
      text TEXT NOT NULL DEFAULT '',
      segments JSONB,
      language VARCHAR(10) NOT NULL DEFAULT 'en',
      confidence DECIMAL(5, 4),
      status VARCHAR(50) NOT NULL DEFAULT 'pending',
      processed_at TIMESTAMP WITH TIME ZONE,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_transcriptions_recording
      ON transcriptions(recording_id);
    CREATE INDEX IF NOT EXISTS idx_transcriptions_status
      ON transcriptions(status) WHERE status != 'completed';

    -- SMS messages
    CREATE TABLE IF NOT EXISTS sms_messages (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      provider VARCHAR(50) NOT NULL,
      provider_id VARCHAR(255) NOT NULL,
      direction VARCHAR(20) NOT NULL,
      from_number VARCHAR(50) NOT NULL,
      to_number VARCHAR(50) NOT NULL,
      body TEXT NOT NULL,
      media_urls JSONB,
      status VARCHAR(50) NOT NULL,
      sent_at TIMESTAMP WITH TIME ZONE NOT NULL,
      delivered_at TIMESTAMP WITH TIME ZONE,
      matched_contact_id VARCHAR(255),
      matched_contact_source VARCHAR(50),
      agent_id VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS idx_sms_messages_tenant_time
      ON sms_messages(tenant_id, sent_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sms_messages_from_number
      ON sms_messages(from_number);
    CREATE INDEX IF NOT EXISTS idx_sms_messages_to_number
      ON sms_messages(to_number);
    CREATE INDEX IF NOT EXISTS idx_sms_messages_contact
      ON sms_messages(matched_contact_id) WHERE matched_contact_id IS NOT NULL;

    -- Contact lookup cache (for fast retrieval)
    CREATE TABLE IF NOT EXISTS contact_cache (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      phone_number VARCHAR(50) NOT NULL,
      contact_data JSONB NOT NULL,
      source_system VARCHAR(50) NOT NULL,
      cached_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMP WITH TIME ZONE NOT NULL,
      UNIQUE(tenant_id, phone_number, source_system)
    );

    CREATE INDEX IF NOT EXISTS idx_contact_cache_lookup
      ON contact_cache(tenant_id, phone_number);
    CREATE INDEX IF NOT EXISTS idx_contact_cache_expiry
      ON contact_cache(expires_at) WHERE expires_at < NOW();

    -- Webhook delivery log (for debugging and reconciliation)
    CREATE TABLE IF NOT EXISTS webhook_log (
      id UUID PRIMARY KEY,
      tenant_id UUID NOT NULL REFERENCES tenants(id),
      provider VARCHAR(50) NOT NULL,
      event_type VARCHAR(100) NOT NULL,
      payload_hash VARCHAR(64) NOT NULL,
      payload JSONB NOT NULL,
      processed_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      processing_time_ms INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_webhook_log_tenant_time
      ON webhook_log(tenant_id, processed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_webhook_log_hash
      ON webhook_log(payload_hash);

    -- Functions for updated_at trigger
    CREATE OR REPLACE FUNCTION update_updated_at_column()
    RETURNS TRIGGER AS $$
    BEGIN
      NEW.updated_at = NOW();
      RETURN NEW;
    END;
    $$ language 'plpgsql';

    -- Apply updated_at triggers
    DROP TRIGGER IF EXISTS update_tenants_updated_at ON tenants;
    CREATE TRIGGER update_tenants_updated_at
      BEFORE UPDATE ON tenants
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

    DROP TRIGGER IF EXISTS update_ams_configurations_updated_at ON ams_configurations;
    CREATE TRIGGER update_ams_configurations_updated_at
      BEFORE UPDATE ON ams_configurations
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

    DROP TRIGGER IF EXISTS update_call_events_updated_at ON call_events;
    CREATE TRIGGER update_call_events_updated_at
      BEFORE UPDATE ON call_events
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

    DROP TRIGGER IF EXISTS update_recordings_updated_at ON recordings;
    CREATE TRIGGER update_recordings_updated_at
      BEFORE UPDATE ON recordings
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

    DROP TRIGGER IF EXISTS update_transcriptions_updated_at ON transcriptions;
    CREATE TRIGGER update_transcriptions_updated_at
      BEFORE UPDATE ON transcriptions
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

    DROP TRIGGER IF EXISTS update_sms_messages_updated_at ON sms_messages;
    CREATE TRIGGER update_sms_messages_updated_at
      BEFORE UPDATE ON sms_messages
      FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
  `;

  await pool.query(schema);
  logger.info('Database schema initialized');
}
