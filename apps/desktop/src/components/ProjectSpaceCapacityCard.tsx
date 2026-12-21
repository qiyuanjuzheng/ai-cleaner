import { useI18n } from '../i18n';
import { formatBytes } from '../lib/format';

export interface ProjectSpaceCapacitySegment {
  key: string;
  projectId: string | null;
  label: string;
  bytes: number;
  pct: number;
  color: string;
}

export interface ProjectSpaceCapacityStats {
  identifiedBytes: number;
  recommendedBytes: number;
  gitRepoCount: number;
  totalWorktrees: number;
}

export interface ProjectSpaceCapacityCardProps {
  stats: ProjectSpaceCapacityStats;
  segments: ProjectSpaceCapacitySegment[];
  selectedProjectId: string | null;
  onJumpToProject: (projectId: string) => void;
}

export function ProjectSpaceCapacityCard({
  stats,
  segments,
  selectedProjectId,
  onJumpToProject,
}: ProjectSpaceCapacityCardProps) {
  const { t } = useI18n();

  if (segments.length === 0) return null;

  return (
    <section className="project-space-capacity-card" aria-label={t('projectSpace.capacity.title')}>
      <div className="project-space-capacity-head">
        <div className="project-space-capacity-primary">
          <span className="project-space-capacity-total mono-num">
            {formatBytes(stats.identifiedBytes)}
          </span>
          <span className="project-space-capacity-label">{t('projectSpace.identifiedLabel')}</span>
        </div>

        <div className="project-space-capacity-metrics">
          {stats.recommendedBytes > 0 && (
            <span className="project-space-metric-pill recommended mono-num">
              {t('projectSpace.recommendedLabel')} {formatBytes(stats.recommendedBytes)}
            </span>
          )}
          {stats.gitRepoCount > 0 && (
            <span className="project-space-metric-pill mono-num">
              {t('projectSpace.capacity.gitRepos', { count: stats.gitRepoCount })}
            </span>
          )}
          {stats.totalWorktrees > 0 && (
            <span className="project-space-metric-pill mono-num">
              {t('projectSpace.capacity.worktrees', { count: stats.totalWorktrees })}
            </span>
          )}
        </div>
      </div>

      <div className="project-space-capacity-bar" role="presentation">
        {segments.map((seg) => (
          <button
            key={seg.key}
            type="button"
            className="project-space-capacity-seg"
            disabled={!seg.projectId}
            onClick={() => seg.projectId && onJumpToProject(seg.projectId)}
            style={{
              width: `${Math.max(seg.pct, 1.5)}%`,
              background: seg.color,
            }}
            title={`${seg.label} · ${formatBytes(seg.bytes)}`}
            aria-label={`${seg.label} ${formatBytes(seg.bytes)}`}
          />
        ))}
      </div>

      <div className="project-space-capacity-legend">
        {segments.map((seg) => (
          <button
            key={seg.key}
            type="button"
            className={`project-space-legend-item ${seg.projectId === selectedProjectId ? 'active' : ''}`}
            disabled={!seg.projectId}
            onClick={() => seg.projectId && onJumpToProject(seg.projectId)}
          >
            <span className="project-space-legend-dot" style={{ background: seg.color }} aria-hidden="true" />
            <span className="project-space-legend-name">{seg.label}</span>
            <span className="project-space-legend-bytes mono-num">{formatBytes(seg.bytes)}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
