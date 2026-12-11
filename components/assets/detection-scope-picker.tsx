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
      className="m-0 min-w-0 shrink-0 border-0 p-0"
      data-discovery-scope=""
      disabled={disabled}
    >
      <legend className="sr-only">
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
    </fieldset>
  );
}
