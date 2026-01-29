/**
 * Logger configuration using Winston
 */

import winston from 'winston';

const logLevel = process.env.LOG_LEVEL || 'info';
const nodeEnv = process.env.NODE_ENV || 'development';

const formatters = [
  winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss.SSS' }),
  winston.format.errors({ stack: true }),
];

// Development: colorized, human-readable
const developmentFormat = winston.format.combine(
  ...formatters,
  winston.format.colorize(),
  winston.format.printf(({ timestamp, level, message, ...meta }) => {
    const metaStr = Object.keys(meta).length ? JSON.stringify(meta, null, 2) : '';
    return `${timestamp} [${level}]: ${message} ${metaStr}`;
  })
);

// Production: JSON for log aggregation
const productionFormat = winston.format.combine(
  ...formatters,
  winston.format.json()
);

export const logger = winston.createLogger({
  level: logLevel,
  format: nodeEnv === 'production' ? productionFormat : developmentFormat,
  defaultMeta: {
    service: 'voip-middleware',
  },
  transports: [
    new winston.transports.Console(),
  ],
});

// Add file transports in production
if (nodeEnv === 'production') {
  logger.add(
    new winston.transports.File({
      filename: '/var/log/voip-middleware/error.log',
      level: 'error',
      maxsize: 10 * 1024 * 1024, // 10MB
      maxFiles: 5,
    })
  );

  logger.add(
    new winston.transports.File({
      filename: '/var/log/voip-middleware/combined.log',
      maxsize: 10 * 1024 * 1024,
      maxFiles: 10,
    })
  );
}
