import { defineConfig } from 'vitest/config';

// Tests never reach GitHub for update notices.
export default defineConfig({ test: { env: { ZER0_NO_UPDATE_CHECK: '1' } } });
