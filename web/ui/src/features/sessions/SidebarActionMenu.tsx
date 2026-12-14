import {
  DropdownMenu,
  type DropdownMenuOption,
} from "@astryxdesign/core/DropdownMenu";
import { MoreHorizontal } from "lucide-react";
import type { ReactNode } from "react";

export function ActionMenu({
  items,
  label,
  alignment = "start",
  icon,
}: {
  items: DropdownMenuOption[];
  label: string;
  alignment?: "start" | "end";
  icon?: ReactNode;
}) {
  return (
    <span className="astryx-menu-trigger">
      <DropdownMenu
        className="sidebar-action-menu"
        button={{
          label,
          icon: icon ?? <MoreHorizontal />,
          isIconOnly: true,
          size: "sm",
          variant: "ghost",
          className: "menu-action-button",
        }}
        items={items}
        menuWidth={240}
        placement="below"
        alignment={alignment}
        hasChevron={false}
      />
    </span>
  );
}
