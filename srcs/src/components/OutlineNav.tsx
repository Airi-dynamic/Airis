import type { ComponentPropsWithoutRef, CSSProperties } from "react";

export default function OutlineNav(props: ComponentPropsWithoutRef<"nav">) {
  return <nav {...props} className="reader-outline-surface" />;
}

export function OutlineLink({
  number,
  topic,
  headingStyle,
  children,
  ...link
}: ComponentPropsWithoutRef<"a"> & {
  number?: string | null;
  topic: Pick<ComponentPropsWithoutRef<"span">, "children" | "dangerouslySetInnerHTML">;
  headingStyle?: CSSProperties;
}) {
  return (
    <a {...link}>
      {number && (
        <span className="toc-section-number" style={headingStyle}>
          {number}
        </span>
      )}
      <span className="toc-section-main">
        <span className="toc-section-topic" style={headingStyle} {...topic} />
        {children}
      </span>
    </a>
  );
}
