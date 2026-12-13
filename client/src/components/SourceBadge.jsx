import React from 'react';

const EVIDENCE_LABELS = {
  verified_live: 'Verified Live',
  measured_local: 'Measured Local',
  operator_published: 'Operator Published',
  customer_reported: 'Customer Reported',
  general_hypothesis: 'General Guidance',
  illustrative_hypothesis: 'Illustrative Example',
};

export default function SourceBadge({ source }) {
  if (!source) return null;
  const label = EVIDENCE_LABELS[source.evidence_level] || source.evidence_level || 'Knowledge Base';

  return (
    <span
      className={`source-badge source-badge--${source.evidence_level || 'default'}`}
      title={`${source.source_file} (page ${source.page}) — ${label}`}
    >
      <span className="source-badge__doc">
        {source.source_file} · p.{source.page}
      </span>
      <span className="source-badge__level">{label}</span>
    </span>
  );
}
