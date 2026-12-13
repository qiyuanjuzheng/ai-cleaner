import {
  AlertCircle,
  CheckCircle2,
  ChevronRight,
  GitBranch,
  HardDrive,
  Layers,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type {
  CheckupDomainCardSummary,
  CheckupDomainId,
  UnifiedCheckupSummary,
} from '../lib/checkupSummary';
import { formatBytes } from '../lib/format';

export interface CheckupDomainsGridProps {
  summary: UnifiedCheckupSummary;
  onOpenDomain: (domain: CheckupDomainId) => void;
  onRetryDomain?: (domain: CheckupDomainId) => void;
}

function DomainIcon({ id }: { id: CheckupDomainId }) {
  switch (id) {
    case 'devCache':
      return <HardDrive size={15} />;
    case 'inventory':
      return <Layers size={15} />;
    case 'worktrees':
      return <GitBranch size={15} />;
  }
}

export function CheckupDomainsGrid({
  summary,
  onOpenDomain,
  onRetryDomain,
}: CheckupDomainsGridProps) {
  const { t } = useI18n();

  const renderCard = (card: CheckupDomainCardSummary) => {
    const title = t(`checkup.domain.${card.id}.title`);
    const desc = t(`checkup.domain.${card.id}.desc`);
    const cta = t(`checkup.domain.${card.id}.cta`);

    return (
      <div
        key={card.id}
        className={`checkup-domain-card is-${card.status}`}
        data-testid={`checkup-domain-card-${card.id}`}
      >
        <div className="checkup-domain-top">
          <span className="checkup-domain-icon" aria-hidden="true">
            <DomainIcon id={card.id} />
          </span>
          <div className="checkup-domain-titles">
            <span className="checkup-domain-title">{title}</span>
            <span className="checkup-domain-desc">{desc}</span>
          </div>
        </div>

        <div className="checkup-domain-metric">
          {card.status === 'loading' ? (
            <span className="checkup-domain-pill is-loading">
              <Loader2 size={12} className="spin-icon" />
              <span>{t('checkup.status.loading')}</span>
            </span>
          ) : card.status === 'error' ? (
            <span className="checkup-domain-pill is-error" title={card.errorMessage ?? undefined}>
              <AlertCircle size={12} />
              <span>{t('checkup.status.error')}</span>
            </span>
          ) : card.status === 'clean' ? (
            <span className="checkup-domain-pill is-clean">
              <CheckCircle2 size={12} />
              <span>{t('checkup.status.clean')}</span>
            </span>
          ) : card.status === 'idle' ? (
            <span className="checkup-domain-pill is-idle">{t('checkup.status.idle')}</span>
          ) : (
            <div className="checkup-domain-ready-values">
              <span className="checkup-domain-size mono-num">
                {card.reclaimableBytes > 0
                  ? formatBytes(card.reclaimableBytes)
                  : t('common.itemsCount', { count: card.itemCount })}
              </span>
              <span className="checkup-domain-sub mono-num">
                {card.reclaimableBytes > 0 && card.itemCount > 0
                  ? t('common.itemsCount', { count: card.itemCount })
                  : null}
                {card.hasEstimate ? ` · ${t('checkup.domain.devCache.estimateNote')}` : ''}
                {card.id === 'inventory' && card.secondaryCount > 0
                  ? `${card.reclaimableBytes > 0 && card.itemCount > 0 ? ' · ' : ''}${t(
                      'checkup.domain.inventory.mcpIssues',
                      { count: card.secondaryCount },
                    )}`
                  : ''}
              </span>
            </div>
          )}
        </div>

        <div className="checkup-domain-footer">
          {card.status === 'error' && onRetryDomain ? (
            <button
              type="button"
              className="checkup-domain-action"
              onClick={() => onRetryDomain(card.id)}
              data-testid={`checkup-domain-retry-${card.id}`}
            >
              <RefreshCw size={12} />
              <span>{t('checkup.status.retry')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="checkup-domain-action"
              onClick={() => onOpenDomain(card.id)}
              data-testid={`checkup-domain-open-${card.id}`}
            >
              <span>{cta}</span>
              <ChevronRight size={13} />
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <section
      className="safe-clean-section checkup-domains-section"
      aria-label={t('checkup.section.heading')}
      data-testid="checkup-domains-section"
    >
      <div className="checkup-section-header">
        <h2 className="safe-clean-section-heading">{t('checkup.section.heading')}</h2>
        <div className="checkup-section-meta">
          {summary.isAnyDomainLoading && (
            <span className="checkup-scanning-badge" data-testid="checkup-scanning-badge">
              <Loader2 size={11} className="spin-icon" />
              <span>{t('checkup.section.scanning')}</span>
            </span>
          )}
          <span className="checkup-total-bill mono-num" data-testid="checkup-total-bill">
            {t('checkup.section.totalBill', { size: formatBytes(summary.totalReclaimableBytes) })}
          </span>
        </div>
      </div>
      <div className="checkup-domains-grid">{summary.domains.map(renderCard)}</div>
    </section>
  );
}
