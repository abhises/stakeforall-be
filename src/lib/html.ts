import sanitizeHtml from "sanitize-html";

/**
 * Cleans hand-written post HTML before it is stored. Layout, classes, inline styles, images, tables and SVG-free
 * markup stay; scripts, iframes, forms, event handlers (onclick=…) and javascript: links are removed, so a post
 * can't run code on stakeforall.com.
 */
export function cleanPostHtml(html: string): string {
  if (!html.trim()) return "";
  return sanitizeHtml(html, {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      "img", "figure", "figcaption", "picture", "source", "section", "article", "header", "footer", "aside",
      "details", "summary", "h1", "h2", "mark", "small", "sup", "sub", "video", "audio",
    ],
    allowedAttributes: {
      "*": ["class", "id", "style", "title", "role", "aria-*", "data-*", "lang", "dir"],
      a: ["href", "name", "target", "rel"],
      img: ["src", "srcset", "sizes", "alt", "width", "height", "loading", "decoding"],
      source: ["src", "srcset", "type", "media", "sizes"],
      video: ["src", "poster", "controls", "muted", "loop", "playsinline", "width", "height", "preload"],
      audio: ["src", "controls", "preload"],
      td: ["colspan", "rowspan", "align"],
      th: ["colspan", "rowspan", "align", "scope"],
      ol: ["start", "type", "reversed"],
      details: ["open"],
    },
    allowedSchemes: ["http", "https", "mailto", "tel"],
    allowedSchemesByTag: { img: ["http", "https", "data"] },
    allowProtocolRelative: false,
    // Links to other sites open in a new tab without handing them this page.
    transformTags: {
      a: (tag, attribs) => {
        if (/^https?:\/\//i.test(attribs.href ?? "") && !/^https?:\/\/([a-z]+\.)?stakeforall\.com(\/|$)/i.test(attribs.href ?? "")) {
          return { tagName: "a", attribs: { ...attribs, target: "_blank", rel: "noopener noreferrer" } };
        }
        return { tagName: tag, attribs };
      },
    },
  });
}

/** Post CSS: `<` can't appear (it could close the <style> tag) and @import can't load other files. */
export const cleanPostCss = (css: string) => css.replace(/</g, "").replace(/@import[^;]*;?/gi, "");

/** JSON-LD must parse as a JSON object or list; stored pretty-printed. Throws on invalid JSON. */
export function cleanJsonLd(text: string): string {
  if (!text.trim()) return "";
  const v: unknown = JSON.parse(text);
  if (!v || typeof v !== "object") throw new Error("JSON-LD must be a JSON object or a list of objects");
  return JSON.stringify(v, null, 2);
}

/** Visible words in HTML, for the reading time. */
export const htmlWords = (html: string) =>
  html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&[a-z#0-9]+;/gi, " ").split(/\s+/).filter(Boolean).length;
