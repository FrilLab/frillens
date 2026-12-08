import { DISCOVERY_GROUPS } from "../../lib/assets/discovery-scope";

export function DetectionScopePicker({
  value,
  onChange,
  disabled,
}: {
  value: number;
  onChange: (mask: number) => void;
  disabled: boolean;
}) {
  return (
    <fieldset
      className="shrink-0 rounded-md border px-2 py-1.5"
      disabled={disabled}
    >
      <legend className="px-1 text-[11px] text-muted">
        {chrome.i18n.getMessage("detectionScopeLabel")}
      </legend>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        {DISCOVERY_GROUPS.map(({ bit, label }) => (
          <label
            key={bit}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px]"
          >
            <input
              type="checkbox"
              className="shrink-0"
              checked={Boolean(value & bit)}
              disabled={value === bit}
              onChange={() => onChange(value ^ bit)}
            />
            {chrome.i18n.getMessage(label)}
          </label>
        ))}
      </div>
      {disabled && (
        <p className="mt-1 text-[10px] text-muted">
          {chrome.i18n.getMessage("detectionScopePausedHint")}
        </p>
      )}
    </fieldset>
  );
}
