import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { type ButtonHTMLAttributes, type Ref, useId } from "react";
import { cn } from "../../lib/utils";
import { Tooltip } from "./tooltip";

const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1 rounded-md text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/90",
        ghost: "hover:bg-accent hover:text-accent-foreground",
        filter:
          "border border-transparent text-foreground hover:bg-accent hover:text-accent-foreground aria-pressed:border-[#1186ce] aria-pressed:text-foreground disabled:text-muted disabled:opacity-100",
        outline:
          "border border-border hover:bg-accent hover:text-accent-foreground",
      },
      size: {
        default: "h-9 px-4 py-2",
        sm: "h-7 px-2 text-xs",
        icon: "h-8 w-8",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);
export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  ref?: Ref<HTMLButtonElement> | undefined;
  asChild?: boolean;
  tooltip?: string;
  wideTooltip?: boolean;
  dangerTooltip?: boolean;
}
export function Button({
  className,
  variant,
  size,
  asChild = false,
  tooltip,
  wideTooltip = false,
  dangerTooltip = false,
  ...props
}: ButtonProps) {
  const id = useId();
  const Component = asChild ? Slot : "button";
  const text = asChild
    ? undefined
    : (tooltip ??
      (size === "icon" ? props.title || props["aria-label"] : undefined));
  const button = (
    <Component
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
      {...(text ? { title: undefined, "aria-describedby": id } : {})}
    />
  );
  return text ? (
    <Tooltip id={id} text={text} wide={wideTooltip} danger={dangerTooltip}>
      {button}
    </Tooltip>
  ) : (
    button
  );
}
