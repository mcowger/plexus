// Adapted from shadcn/ui's base-nova Combobox for Plexus dialogs.
import { Combobox as Primitive } from '@base-ui/react/combobox';
import { Check, ChevronsUpDown, Search } from 'lucide-react';

export const Combobox = Primitive.Root;
export const ComboboxGroup = Primitive.Group;
export const ComboboxCollection = Primitive.Collection;

export function ComboboxTrigger({ children, ...props }: Primitive.Trigger.Props) {
  return (
    <Primitive.Trigger
      className="bg-bg-glass border-border-glass text-text focus-visible:border-primary flex h-[27px] w-full items-center justify-between gap-2 rounded-sm border px-2 text-xs outline-none disabled:opacity-60"
      {...props}
    >
      <span className="truncate">{children}</span>
      <ChevronsUpDown className="text-text-muted size-3.5 shrink-0" />
    </Primitive.Trigger>
  );
}

export function ComboboxContent(props: Primitive.Popup.Props) {
  return (
    <Primitive.Portal>
      <Primitive.Positioner sideOffset={4} align="start" className="isolate z-[420]">
        <Primitive.Popup
          data-slot="combobox-content"
          className="bg-bg-surface border-border text-text flex max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) flex-col overflow-hidden rounded-md border text-xs shadow-md"
          {...props}
        />
      </Primitive.Positioner>
    </Primitive.Portal>
  );
}

export function ComboboxInput(props: Primitive.Input.Props) {
  return (
    <div className="border-border flex shrink-0 items-center gap-2 border-b px-2">
      <Search className="text-text-muted size-3.5" />
      <Primitive.Input className="h-8 min-w-0 flex-1 bg-transparent outline-none" {...props} />
    </div>
  );
}

export function ComboboxList(props: Primitive.List.Props) {
  return (
    <Primitive.List
      className="max-h-64 scroll-py-1 overflow-y-auto overscroll-contain p-1 data-empty:p-0"
      {...props}
    />
  );
}

export function ComboboxLabel(props: Primitive.GroupLabel.Props) {
  return (
    <Primitive.GroupLabel
      className="text-text-secondary px-2 py-1 text-[11px] font-semibold"
      {...props}
    />
  );
}

export function ComboboxItem({ children, ...props }: Primitive.Item.Props) {
  return (
    <Primitive.Item
      data-slot="combobox-item"
      className="data-highlighted:bg-bg-hover relative flex cursor-default items-center rounded-sm py-1.5 pr-8 pl-2 outline-none select-none"
      {...props}
    >
      {children}
      <Primitive.ItemIndicator className="absolute right-2">
        <Check size={14} />
      </Primitive.ItemIndicator>
    </Primitive.Item>
  );
}

export function ComboboxEmpty(props: Primitive.Empty.Props) {
  return <Primitive.Empty className="text-text-muted py-3 text-center empty:hidden" {...props} />;
}
