import * as SelectPrimitive from "@radix-ui/react-select";
import { cls } from "../utils/format";
import { Icon } from "./icons";

/** One row in a select or combobox panel. */
export type SelectOption = {
  value: string;
  label: string;
  hint?: string;
  disabled?: boolean;
};

/**
 * App-wide single-choice select. Radix owns the listbox, keyboard handling and
 * collision-aware positioning; the product only supplies design-system classes,
 * so the panel looks the same on Windows (WebView2) and macOS (WKWebView).
 */
export function Select({
  value,
  options,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
  className,
  id,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  className?: string;
  id?: string;
}) {
  const selected = options.find((option) => option.value === value);
  return (
    <SelectPrimitive.Root value={value} onValueChange={onChange} disabled={disabled}>
      <SelectPrimitive.Trigger
        id={id}
        className={cls("dropdown-trigger", className)}
        aria-label={ariaLabel}
      >
        <span className={cls("dropdown-value", !selected && "placeholder")}>
          {selected?.label ?? placeholder ?? value}
        </span>
        <SelectPrimitive.Icon className="dropdown-caret">
          <Icon name="chevron" size={14} />
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          className="dropdown-panel"
          position="popper"
          sideOffset={6}
          collisionPadding={10}
        >
          <SelectPrimitive.Viewport className="dropdown-viewport">
            {options.map((option) => (
              <SelectPrimitive.Item
                key={option.value}
                value={option.value}
                disabled={option.disabled}
                className="dropdown-option"
              >
                <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                {option.hint ? <span className="dropdown-option-hint">{option.hint}</span> : null}
                <SelectPrimitive.ItemIndicator className="dropdown-option-check">
                  <Icon name="check" size={14} />
                </SelectPrimitive.ItemIndicator>
              </SelectPrimitive.Item>
            ))}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}
