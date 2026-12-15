import { BlogSocialLinks } from "./SocialLinks";
import { siteProfile } from "./site-profile.mjs";

export function ReaderBrand({ siteBase }: { siteBase: string }) {
  return (
    <>
      <a className="tb-brand-link blog-wordmark" href={`${siteBase}blog.html`} aria-label={siteProfile.title}>
        {siteProfile.avatar && (
          <span className="blog-avatar-display" aria-hidden="true">
            <span className="blog-avatar">
              <img src={`${siteBase}blog-assets/avatar.webp`} alt="" width="32" height="32" />
            </span>
            <img
              className="blog-avatar-preview"
              src={`${siteBase}blog-assets/avatar.webp`}
              alt=""
              width="360"
              height="360"
            />
          </span>
        )}
        <span>{siteProfile.name || siteProfile.title}</span>
        {siteProfile.name && <span className="blog-brand-suffix">的博客</span>}
      </a>
      <BlogSocialLinks links={siteProfile.social} />
    </>
  );
}
