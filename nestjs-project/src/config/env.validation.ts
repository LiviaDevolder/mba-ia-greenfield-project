import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DB_HOST: Joi.string().default('localhost'),
  DB_PORT: Joi.number().default(5432),
  DB_USERNAME: Joi.string().required(),
  DB_PASSWORD: Joi.string().required(),
  DB_NAME: Joi.string().required(),
  JWT_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  CONFIRMATION_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  PASSWORD_RESET_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  APP_URL: Joi.string().uri().default('http://localhost:3000'),
  MAIL_HOST: Joi.string().default('mailpit'),
  MAIL_PORT: Joi.number().default(1025),
  MAIL_FROM: Joi.string().default('"StreamTube" <noreply@streamtube.com>'),
  S3_ENDPOINT: Joi.string().uri().required(),
  S3_PUBLIC_ENDPOINT: Joi.string().uri().required(),
  S3_REGION: Joi.string().default('us-east-1'),
  S3_ACCESS_KEY: Joi.string().required(),
  S3_SECRET_KEY: Joi.string().required(),
  S3_BUCKET: Joi.string().required(),
  REDIS_HOST: Joi.string().default('redis'),
  REDIS_PORT: Joi.number().port().default(6379),
  VIDEO_QUEUE_NAME: Joi.string().default('video-processing'),
  VIDEO_MAX_SIZE_BYTES: Joi.number()
    .integer()
    .min(1)
    .max(5_497_558_138_880)
    .default(10_737_418_240),
  VIDEO_UPLOAD_PART_SIZE_BYTES: Joi.number()
    .integer()
    .min(5_242_880)
    .max(5_368_709_120)
    .default(104_857_600),
  VIDEO_PRESIGN_TTL_SECONDS: Joi.number().integer().min(60).default(3600),
  VIDEO_PROCESS_ATTEMPTS: Joi.number().integer().min(1).default(3),
  VIDEO_PROCESS_BACKOFF_MS: Joi.number().integer().min(0).default(5000),
  VIDEO_WORKER_CONCURRENCY: Joi.number().integer().min(1).default(1),
  SWAGGER_ENABLED: Joi.string().valid('true', 'false').default('false'),
});
