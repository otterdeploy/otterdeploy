/** A block of `KEY=value` lines. The three "edit as .env" surfaces share it. */
import { useTranslation } from "react-i18next";

import { CodeEditor, type CodeEditorProps } from "./code-editor";

export function DotenvEditor(
  props: Pick<
    CodeEditorProps,
    "value" | "onChange" | "placeholder" | "readOnly" | "autoFocus" | "className"
  >,
) {
  const { t } = useTranslation();
  return (
    <CodeEditor {...props} sizing="content" language="dotenv" label={t("codeEditor.dotenv")} />
  );
}
