import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import matter from "gray-matter";
import { marked } from "marked";
import markedFootnote from "marked-footnote";
import * as cheerio from "cheerio";

const POSTS = "posts";
const OUT = "blog";

// One entry per language.
const LANGS = {
  eng: {
    html: "en", index: "pages/writing.html", url: "/pages/writing.html",
    back: "Back To Articles", by: "By", other: "Español",
    toc: "Table Of Contents", notes: "Footnotes",
  },
  esp: {
    html: "es", index: "pages/writing_esp.html", url: "/pages/writing_esp.html",
    back: "Regresa al Blog", by: "Por", other: "English",
    toc: "Tabla de Contenidos", notes: "Notas",
  },
};
type Lang = keyof typeof LANGS;

// The script only rewrites what is between these two comments.
const START = "<!-- posts:start -->";
const END = "<!-- posts:end -->";

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

marked.use(markedFootnote());

// Copy each footnote next to its reference. CSS decides which copy is shown.
function addSidenotes(html: string, file: string) {
  const $ = cheerio.load(html, null, false);

  $("a[data-footnote-ref]").each((_, el) => {
    const ref = $(el);
    const note = $(`[id="${ref.attr("href")!.slice(1)}"]`).clone();
    note.find("[data-footnote-backref]").remove();

    // A sidenote sits inside a paragraph, so it can only hold inline HTML.
    if (note.children(":not(p)").length) {
      throw new Error(`${file}: footnotes can only contain paragraphs`);
    }
    const body = note
      .children("p")
      .map((_, p) => $(p).html()!.trim())
      .get()
      .join("<br>");

    ref.parent().after(
      `<span class="sidenote"><sup>${ref.text()}</sup> ${body}</span>`,
    );
  });

  return $.html();
}

// An image alone in its paragraph, with a "title", becomes a figure with a caption.
function addCaptions(html: string) {
  const $ = cheerio.load(html, null, false);

  $("p > img[title]:only-child").each((_, el) => {
    const img = $(el);
    const paragraph = img.parent();
    if (paragraph.text().trim()) return; // there is other text around the image

    const caption = $("<figcaption></figcaption>").text(img.attr("title")!);
    img.removeAttr("title");
    paragraph.replaceWith($("<figure></figure>").append(img, caption));
  });

  return $.html();
}

// Style "##" headings like your section titles and list them at the top.
function addContents(html: string, label: string) {
  const $ = cheerio.load(html, null, false);
  const used = new Set<string>();

  const links = $("h2")
    .not("#footnote-label")
    .map((_, el) => {
      const heading = $(el);
      const base =
        heading.text().normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()
          .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "section";
      let id = base;
      for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
      used.add(id);
      heading.attr("id", id).addClass("article_header_1");
      return `<a href="#${id}">${escapeHtml(heading.text())}</a><br><br>`;
    })
    .get();

  const toc = links.length
    ? `<h2 class="main_subheader">${label}</h2>\n<p class="byline">\n${links.join("\n")}\n</p>`
    : "";
  return { content: $.html(), toc };
}

const template = await readFile("template.html", "utf8");

// One pass, so "{{...}}" written inside a post is left alone.
const render = (values: Record<string, string>) =>
  template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? "");

type Post = {
  slug: string; title: string; date: string; lang: Lang;
  subtitle: string; description: string; translation: string; body: string;
};
const list: Post[] = [];

for (const file of await readdir(POSTS)) {
  if (!file.endsWith(".md")) continue;

  const { data, content } = matter(await readFile(path.join(POSTS, file), "utf8"));
  if (data.draft) continue;
  if (!data.title || !data.date) throw new Error(`${file}: needs "title" and "date"`);

  if (!Object.hasOwn(LANGS, data.lang)) throw new Error(`${file}: "lang" must be "eng" or "esp"`);
  const lang = data.lang as Lang;

  list.push({
    slug: path.basename(file, ".md"),
    title: escapeHtml(String(data.title)),
    date: new Date(data.date).toISOString().slice(0, 10),
    lang,
    subtitle: escapeHtml(String(data.subtitle ?? "")),
    description: escapeHtml(String(data.description ?? "")),
    translation: String(data.translation ?? ""),
    body: content,
  });
}

for (const post of list) {
  const text = LANGS[post.lang];
  if (post.translation && !list.some((p) => p.slug === post.translation)) {
    throw new Error(`${post.slug}.md: no published post called "${post.translation}"`);
  }

  const html = addCaptions(addSidenotes(await marked.parse(post.body), `${post.slug}.md`))
    .replace(/>Footnotes<\/h2>/, `>${text.notes}</h2>`);
  const { content, toc } = addContents(html, text.toc);
  const [year, month, day] = post.date.split("-");

  await mkdir(path.join(OUT, post.slug), { recursive: true });
  await writeFile(
    path.join(OUT, post.slug, "index.html"),
    render({
      title: post.title,
      subtitle: post.subtitle,
      description: post.description,
      htmlLang: text.html,
      indexUrl: text.url,
      back: text.back,
      by: text.by,
      date: `${day} - ${month} - ${year}`,
      translation: post.translation
        ? `<a href="/${OUT}/${encodeURIComponent(post.translation)}/">${text.other}</a>`
        : "",
      toc,
      content,
    }),
  );
}

list.sort((a, b) => b.date.localeCompare(a.date));

// "October 2026" or "octubre 2026", as on your writing pages.
const monthName = (date: string, locale: string) =>
  `${new Date(date).toLocaleDateString(locale, { month: "long", timeZone: "UTC" })} ${date.slice(0, 4)}`;

for (const [lang, { html, index }] of Object.entries(LANGS)) {
  const months = new Map<string, string[]>();
  for (const p of list.filter((p) => p.lang === lang)) {
    const month = monthName(p.date, html);
    const [year, m, day] = p.date.split("-");
    const link = `<a href="/${OUT}/${p.slug}/"><b>(${day} / ${m} / ${year})</b> ${p.title}</a>`;
    months.set(month, [...(months.get(month) ?? []), link]);
  }

  const sections = [...months]
    .map(([month, links]) =>
      `<h2 class="main_subheader">${month}</h2>\n<p class="article_block paragraph">\n${links.join("<br>\n")}\n</p>`)
    .join("\n");

  const page = await readFile(index, "utf8");
  const start = page.indexOf(START);
  const end = page.indexOf(END);
  if (start === -1 || end < start) throw new Error(`${index}: add ${START} and ${END} where the list goes`);

  await writeFile(index, `${page.slice(0, start)}${START}\n${sections}\n${page.slice(end)}`);
}

console.log(`Built ${list.length} post(s)`);
