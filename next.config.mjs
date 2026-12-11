import path from 'node:path';
import pkg from './package.json' with { type: 'json' };

/** @type {import('next').NextConfig} */
const nextConfig = {
  devIndicators: false,
  output: 'standalone',
  outputFileTracingExcludes: {
    '*': ['./data/chatgpt-private/**', './data/chatgpt-analysis-verification.json'],
  },
  images: {
    remotePatterns: [
      {
        hostname: 's2.googleusercontent.com',
      },
    ],
  },
  serverExternalPackages: [
    'playwright',
  ],
  outputFileTracingIncludes: {
    '/api/**': [
      './skills/**',
      './scripts/browser-collect.mjs',
      './scripts/browser-collector.mjs',
      './scripts/collect-events.mjs',
      './scripts/collect-scheduler.mjs',
      './plugin/skills/ai-search-visibility-check/references/**',
      './plugin/skills/ai-search-visibility-check/scripts/**',
    ],
  },
  env: {
    NEXT_PUBLIC_VERSION: pkg.version,
  },
  turbopack: {
    root: process.cwd(),
  },
};

export default nextConfig;
