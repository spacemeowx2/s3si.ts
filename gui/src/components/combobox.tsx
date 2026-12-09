import { useState } from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { Command } from "cmdk";
import { cls } from "../utils/format";
import { Icon } from "./icons";
import type { SelectOption } from "./select";

/**
 * Searchable picker for values that can also be typed by hand (capture device
 * names the backend did not enumerate). Radix Popover owns focus, outside
 * clicks and collision handling; cmdk owns filtering and list keyboard nav.
 *
 * The search box always starts empty, so opening the picker lists every known
 * device instead of filtering down to the value that happens to be selected.
 */
export function Combobox({
  value,
  options,
  onChange,
  disabled,
  placeholder,
  ariaLabel,
  searchPlaceholder,
  noResultsLabel,
  customLabel,
  className,
  id,
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  ariaLabel?: string;
  searchPlaceholder?: string;
  noResultsLabel?: string;
  /** Template for the "use what I typed" row, e.g. use "name". */
  customLabel?: (name: string) => string;
  className?: string;
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");

  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const exact = options.some(
    (option) => option.value.toLowerCase() === lower || option.label.toLowerCase() === lower,
  );
  const showCustom = !!trimmed && !exact && customLabel !== undefined;

  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };

  return (
    <PopoverPrimitive.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setQuery("");
      }}
    >
      <PopoverPrimitive.Trigger asChild>
        <button
          type="button"
          id={id}
          className={cls("dropdown-trigger", className)}
          aria-label={ariaLabel}
          disabled={disabled}
        >
          <span className={cls("dropdown-value", !value && "placeholder")}>
            {value || placeholder || ""}
          </span>
          <span className="dropdown-caret">
            <Icon name="chevron" size={14} />
          </span>
        </button>
      </PopoverPrimitive.Trigger>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content
          className="dropdown-panel dropdown-combobox"
          sideOffset={6}
          align="start"
          collisionPadding={10}
          aria-label={ariaLabel}
        >
          <Command shouldFilter loop className="dropdown-command">
            <div className="dropdown-search-row">
              <Command.Input
                className="dropdown-search"
                placeholder={searchPlaceholder}
                value={query}
                onValueChange={setQuery}
              />
            </div>
            <Command.List className="dropdown-viewport">
              <Command.Empty className="dropdown-empty">{noResultsLabel}</Command.Empty>
              {options.map((option) => (
                <Command.Item
                  key={option.value}
                  value={option.value}
                  disabled={option.disabled}
                  className={cls("dropdown-option", option.value === value && "selected")}
                  onSelect={() => pick(option.value)}
                >
                  <span className="dropdown-option-label">{option.label}</span>
                  {option.hint ? <span className="dropdown-option-hint">{option.hint}</span> : null}
                  {option.value === value ? (
                    <span className="dropdown-option-check">
                      <Icon name="check" size={14} />
                    </span>
                  ) : null}
                </Command.Item>
              ))}
              {showCustom ? (
                <Command.Item
                  value={`__custom__${trimmed}`}
                  className="dropdown-option dropdown-option-custom"
                  onSelect={() => pick(trimmed)}
                >
                  <span className="dropdown-option-label">{customLabel(trimmed)}</span>
                </Command.Item>
              ) : null}
            </Command.List>
          </Command>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
