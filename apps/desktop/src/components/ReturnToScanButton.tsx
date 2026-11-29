import { ChevronLeft } from 'lucide-react';

interface ReturnToScanButtonProps {
  disabled?: boolean;
  onClick: () => void;
}

/**
 * Return_To_Scan_Control（需求 11.16）：低强调的文本幽灵按钮，视觉权重低于紧邻的主操作按钮。
 * 标签、title、data-testid 与点击行为保持不变。
 */
export function ReturnToScanButton({ disabled, onClick }: ReturnToScanButtonProps) {
  return (
    <button
      type="button"
      className="btn-ghost-text return-to-scan-btn"
      disabled={disabled}
      onClick={onClick}
      title="返回扫描并清空本次结果"
      data-testid="return-to-idle-btn"
    >
      <ChevronLeft size={13} aria-hidden="true" />
      <span>返回扫描</span>
    </button>
  );
}
