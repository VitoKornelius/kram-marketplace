import { useEffect } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";

export function DescriptionEditor({ value, onChange, disabled }: { value: string; onChange: (html: string) => void; disabled: boolean }) {
  const editor = useEditor({
    extensions: [StarterKit.configure({ heading: { levels: [2, 3] }, blockquote: false, code: false, codeBlock: false, horizontalRule: false, strike: false, link: false, underline: false, trailingNode: false })],
    content: value, editable: !disabled, shouldRerenderOnTransaction: true,
    editorProps: { attributes: { class: "product-rich-input", role: "textbox", "aria-label": "Опис товару", "aria-multiline": "true" } },
    onUpdate: ({ editor: current }) => onChange(current.getHTML()),
  });
  useEffect(() => { editor?.setEditable(!disabled); }, [disabled, editor]);
  if (!editor) return <p>Завантажуємо редактор…</p>;
  return <div className={`product-editor ${disabled ? "is-disabled" : ""}`}><div className="product-editor-toolbar" role="group" aria-label="Форматування опису">
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("paragraph")} onClick={() => editor.chain().focus().setParagraph().run()}>Абзац</button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("heading", { level: 2 })} onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}>Заголовок 2</button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("heading", { level: 3 })} onClick={() => editor.chain().focus().toggleHeading({ level: 3 }).run()}>Заголовок 3</button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("bold")} onClick={() => editor.chain().focus().toggleBold().run()}><strong>Жирний</strong></button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("italic")} onClick={() => editor.chain().focus().toggleItalic().run()}><em>Курсив</em></button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("bulletList")} onClick={() => editor.chain().focus().toggleBulletList().run()}>Список</button>
    <button type="button" disabled={disabled} aria-pressed={editor.isActive("orderedList")} onClick={() => editor.chain().focus().toggleOrderedList().run()}>Нумерація</button>
  </div><EditorContent editor={editor} /><small className="field-hint">Заголовки, абзаци та списки. Зображення додаються окремо після збереження товару.</small></div>;
}
