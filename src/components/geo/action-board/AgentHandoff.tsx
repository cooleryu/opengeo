'use client';

import { useMemo } from 'react';
import { ChevronDown } from 'lucide-react';
import type { ActionBoardMessageKey } from '@/lib/geo/optimization/action-board-messages';
import { auditMatchesTarget, buildAgentHandoffPrompt, droppedReviews } from '@/lib/geo/optimization/agent-handoff';
import type { PageAuditRecord } from '@/lib/geo/optimization/page-audit';
import { CopyButton, type BoardText } from './action-board-shared';

const REASONS = new Set(['false_negative', 'double_standard', 'self_defeating', 'lever_overclaim', 'unsupported', 'change_safety']);

/** Copies a ready-to-paste prompt that lets a coding agent redo this page's audit and send it back. */
export function CopyForCodingAgent({
  projectId,
  target,
  audit,
  text,
}: {
  projectId: string;
  target: { label: string; url?: string; path?: string; assetId?: string };
  audit: PageAuditRecord | null;
  text: BoardText;
}) {
  const prompt = useMemo(() => {
    const matched = auditMatchesTarget(target, audit);
    return buildAgentHandoffPrompt({
      projectId,
      targetAssetId: target.assetId ?? (matched ? audit?.targetAssetId : undefined),
      targetLabel: target.label,
      targetUrl: target.url ?? (matched ? audit?.targetUrl : null),
      targetKind: matched ? audit?.targetKind : undefined,
      localFilePath: target.path ?? (matched ? audit?.localFilePath : null),
      audit,
    });
  }, [projectId, target, audit]);
  return <CopyButton value={prompt} label={text.tk('fc.copyForAgent')} />;
}

/** Findings the independent review removed: out of the way, but one click from their reasons. */
export function RemovedByReview({ audit, text }: { audit: PageAuditRecord | null; text: BoardText }) {
  const dropped = droppedReviews(audit);
  if (!dropped.length) return null;
  return (
    <details className="ab-ev-box ab-removed">
      <summary>
        <ChevronDown size={14} className="ab-ev-caret" />
        <span>{text.tn('fc.removedByReview', dropped.length)}</span>
      </summary>
      <div className="ab-ev-panel">
        <ul className="ab-ev-list">
          {dropped.map((review) => (
            <li key={review.findingId}>
              <strong>{review.title}</strong>
              {review.reason && REASONS.has(review.reason) && (
                <span className="ab-removed-reason">{text.tk(`fc.reason.${review.reason}` as ActionBoardMessageKey)}</span>
              )}
              {review.note && <span className="ab-removed-note">{review.note}</span>}
            </li>
          ))}
        </ul>
      </div>
    </details>
  );
}
