import type { AriaAttributes, ReactNode } from "react";

interface ToolbarActionProps extends AriaAttributes {
  id?: string;
  className?: string;
  title?: string;
  "aria-label": string;
  label?: string;
  href?: string;
  hidden?: boolean;
  children: ReactNode;
}

/** 有导航目标的操作保留链接能力。图标、可选文字和反馈沿用同一个控件。 */
export function ToolbarAction({ href, className, label, children, ...props }: ToolbarActionProps) {
  const classes = className ? `tb-btn ${className}` : "tb-btn";
  const content = (
    <>
      {children}
      {label && <span className="tb-action-label">{label}</span>}
    </>
  );
  return href ? (
    <a className={classes} href={href} {...props}>
      {content}
    </a>
  ) : (
    <button className={classes} type="button" {...props}>
      {content}
    </button>
  );
}
