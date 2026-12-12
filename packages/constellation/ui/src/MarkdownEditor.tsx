import { Button } from "@cloudflare/kumo";
import { CodeIcon, ListBulletsIcon, ListNumbersIcon, TextBIcon, TextItalicIcon } from "@phosphor-icons/react";
import type { Editor } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { Markdown } from "@tiptap/markdown";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { type ReactNode, useEffect, useId, useRef } from "react";

/** Only what style-guide instructions use: paragraphs, bold, italic, code and lists. */
export const instructionKit = StarterKit.configure({
  blockquote: false,
  codeBlock: false,
  heading: false,
  horizontalRule: false,
  link: false,
  strike: false,
  underline: false,
});

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">" };

/** The serializer escapes for Markdown renderers, but instructions reach the model as raw text. */
// shortcut: undoes every backslash escape, so a literal `\*` or `*word*` reloads as formatting; escape per character if that bites.
export const unescapeMarkdown = (markdown: string): string =>
  markdown.replace(/\\([\\`*_[\]~])|&(?:amp|lt|gt);/g, (match, escaped: string | undefined) => escaped ?? ENTITIES[match] ?? match);

/** Saved text never holds HTML, so `<` and `&` are literal; escape them so the parser doesn't read tags or entities. */
export const literalMarkup = (markdown: string): string =>
  markdown
    // An escaped backtick (an odd number of backslashes before it) doesn't open a code span.
    .split(/((?<=(?:^|[^\\])(?:\\\\)*)`[^`\n]*`)/)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/&/g, "&amp;").replace(/</g, "&lt;")))
    .join("");

const TOOLS: { name: string; label: string; icon: ReactNode; toggle: (editor: Editor) => boolean }[] = [
  { name: "bold", label: "Bold", icon: <TextBIcon />, toggle: (e) => e.chain().focus().toggleBold().run() },
  { name: "italic", label: "Italic", icon: <TextItalicIcon />, toggle: (e) => e.chain().focus().toggleItalic().run() },
  { name: "code", label: "Code", icon: <CodeIcon />, toggle: (e) => e.chain().focus().toggleCode().run() },
  { name: "bulletList", label: "Bulleted list", icon: <ListBulletsIcon />, toggle: (e) => e.chain().focus().toggleBulletList().run() },
  { name: "orderedList", label: "Numbered list", icon: <ListNumbersIcon />, toggle: (e) => e.chain().focus().toggleOrderedList().run() },
];

const CONTENT_CLASS = [
  "min-h-56 max-h-[32rem] overflow-y-auto px-3 py-2 text-base outline-none",
  "[&_p+p]:mt-2 [&_p+ol]:mt-1 [&_p+ul]:mt-1 [&_ol+p]:mt-2 [&_ul+p]:mt-2",
  "[&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-6",
  "[&_strong]:font-semibold [&_code]:rounded [&_code]:bg-kumo-recessed [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em]",
].join(" ");

export function MarkdownEditor({
  label,
  value,
  onChange,
  placeholder = "",
}: {
  label: string;
  value: string;
  onChange: (markdown: string) => void;
  placeholder?: string | undefined;
}) {
  const labelId = useId();
  const emitted = useRef(value);
  const editor = useEditor({
    extensions: [instructionKit, Markdown, Placeholder.configure({ placeholder })],
    content: literalMarkup(value),
    contentType: "markdown",
    editorProps: { attributes: { role: "textbox", "aria-multiline": "true", "aria-labelledby": labelId, class: CONTENT_CLASS } },
    onUpdate: ({ editor: e }) => {
      emitted.current = unescapeMarkdown(e.getMarkdown());
      onChange(emitted.current);
    },
  });
  const active = useEditorState({ editor, selector: ({ editor: e }) => TOOLS.map((t) => e?.isActive(t.name) ?? false) });

  // Reset and other outside changes replace the content; our own edits come back unchanged and are skipped.
  useEffect(() => {
    if (!editor || value === emitted.current) return;
    emitted.current = value;
    editor.commands.setContent(literalMarkup(value), { contentType: "markdown", emitUpdate: false });
  }, [editor, value]);

  return (
    <div className="flex flex-col gap-1.5">
      <span id={labelId} className="text-base font-medium text-kumo-default" onClick={() => editor?.commands.focus()}>
        {label}
      </span>
      <div className="overflow-hidden rounded-lg bg-kumo-control ring ring-kumo-line focus-within:ring-kumo-focus">
        <div role="toolbar" aria-label={`${label} formatting`} className="flex gap-0.5 border-b border-kumo-line p-1">
          {TOOLS.map((t, i) => (
            <Button
              key={t.name}
              size="sm"
              shape="square"
              variant={active?.[i] ? "secondary" : "ghost"}
              icon={t.icon}
              aria-label={t.label}
              aria-pressed={active?.[i] ?? false}
              disabled={!editor}
              onClick={() => editor && t.toggle(editor)}
            />
          ))}
        </div>
        <EditorContent editor={editor} />
      </div>
    </div>
  );
}
