import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  PORT: z.string().default('5000'),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  API_PREFIX: z.string().default('/api/v1'),
  CORS_ORIGIN: z.string().default('http://localhost:5173'),
  DATABASE_URL: z.string().default('postgresql://postgres:postgres@localhost:5432/whatslandlord_erp?schema=public'),
  JWT_ACCESS_SECRET: z.string().default('whatslandlord_access_token_secret_key_2026_super_secure'),
  JWT_ACCESS_EXPIRES_IN: z.string().default('7d'),
  JWT_REFRESH_SECRET: z.string().default('whatslandlord_refresh_token_secret_key_2026_super_secure'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('7d'),
  BCRYPT_SALT_ROUNDS: z.string().default('12').transform(Number),
  CLOUDINARY_CLOUD_NAME: z.string().optional().default(''),
  CLOUDINARY_API_KEY: z.string().optional().default(''),
  CLOUDINARY_API_SECRET: z.string().optional().default(''),
  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_MODEL: z.string().optional().default('gpt-4o'),
  OPENAI_ORG_ID: z.string().optional().default(''),
});

export const env = envSchema.parse(process.env);

// Sensitive routes cannot depend on the source tree's development defaults.
const defaults = envSchema.parse({});
const credentials = [env.JWT_ACCESS_SECRET, env.JWT_REFRESH_SECRET];
export const communicationsKeysReady =
  credentials[0] !== credentials[1] &&
  credentials.every(value => value.trim().length > 0 &&
    ![defaults.JWT_ACCESS_SECRET, defaults.JWT_REFRESH_SECRET].includes(value.trim()));
