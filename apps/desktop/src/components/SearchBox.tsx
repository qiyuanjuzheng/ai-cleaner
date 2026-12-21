import { Search, X } from 'lucide-react';

export interface SearchBoxProps {
  value: string;
  onChange: (next: string) => void;
  placeholder: string;
  ariaLabel: string;
  clearAriaLabel: string;
  className?: string;
  inputTestId?: string;
}

export function SearchBox({
  value,
  onChange,
  placeholder,
  ariaLabel,
  clearAriaLabel,
  className,
  inputTestId,
}: SearchBoxProps) {
  return (
    <div className={className ? `search-box ${className}` : 'search-box'}>
      <Search size={13} style={{ color: 'var(--text-tertiary)', flexShrink: 0 }} aria-hidden="true" />
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-label={ariaLabel}
        data-testid={inputTestId}
      />
      {value && (
        <button
          type="button"
          className="search-box-clear"
          onClick={() => onChange('')}
          aria-label={clearAriaLabel}
        >
          <X size={13} />
        </button>
      )}
    </div>
  );
}
