'use client';

import { useUiLanguage } from './UiLanguageContext';
import './companion-links.css';

export const REMOTE_MCP_ENDPOINT = 'https://mcp.getopengeo.com/mcp';

const LINKS = [
  { href: 'https://getopengeo.com/mcp?utm_source=local_app', en: 'Remote MCP', zh: '远程 MCP' },
  { href: 'https://getopengeo.com/query-fan-out?utm_source=local_app', en: 'Query Fan-Out', zh: '查询扩展' },
  {
    href: 'https://getopengeo.com/pricing?utm_source=local_app',
    en: 'Done-for-you Sprint / $0 Audit',
    zh: '代做服务 / $0 体检报告',
  },
];

/** Hosted pages that complement this local app. Plain links: nothing loads until one is clicked. */
export function CompanionLinks({ className = '' }: { className?: string }) {
  const { uiLanguage } = useUiLanguage();
  const isEn = uiLanguage === 'en';
  return (
    <div
      role="group"
      className={`og-companion-links ${className}`.trim()}
      aria-label={isEn ? 'On getopengeo.com' : 'getopengeo.com 在线服务'}
    >
      {LINKS.map((link) => (
        <a key={link.href} href={link.href} target="_blank" rel="noopener noreferrer">
          {isEn ? link.en : link.zh}
        </a>
      ))}
    </div>
  );
}
