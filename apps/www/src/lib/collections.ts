import { pageSchema } from "fumadocs-core/source/schema";
import { defineDocs } from "fumadocs-mdx/macro";

// The fumadocs-mdx Vite plugin compiles this call into imports of the content
// files. It reads the options statically, so they stay inline and literal.
//
// This module is separate from lib/source.ts because the browser runs whatever
// module `docsClient` is exported from, and the OpenAPI source is server-only.
export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    schema: pageSchema.extend({
      // Navigation labels should remain short. Pages that need a more
      // descriptive search-result title can opt in without changing the H1 or
      // sidebar label.
      seoTitle: pageSchema.shape.title.optional(),
    }),
    // Stamps each page with its last git commit date, so /sitemap.xml can carry
    // a real <lastmod>. Without it crawlers have no signal for what changed and
    // recrawl the whole site on their own slow schedule.
    //
    // This is Git's best available date. A shallow clone can make its boundary
    // commit look like every unchanged file's latest commit, so the app
    // publishes these dates only when Vite proves that history is complete.
    lastModified: true,
  },
});

/** Compiled page content for the docs route, loaded one page at a time. */
export const docsClient = docs.client();
