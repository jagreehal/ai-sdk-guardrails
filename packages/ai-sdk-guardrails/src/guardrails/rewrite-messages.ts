interface TextPart {
  type: string;
  text?: string;
}

interface Message {
  role: string;
  content: string | Array<{ type: string }>;
}

const isTextPart = (part: TextPart): part is TextPart & { text: string } =>
  part.type === 'text' && part.text !== undefined;

/**
 * Copies messages with `rewrite` applied to the text the user and assistant
 * wrote. System messages, tool activity, reasoning and files stay as they are.
 */
export async function rewriteMessages<M extends Message>(
  messages: ReadonlyArray<M>,
  rewrite: (text: string) => Promise<string>,
): Promise<Array<M>> {
  return Promise.all(
    messages.map(async (message) => {
      if (message.role !== 'user' && message.role !== 'assistant') {
        return message;
      }

      const { content } = message;

      const rewritten = Array.isArray(content)
        ? await Promise.all(
            content.map(async (part: TextPart) =>
              isTextPart(part)
                ? { ...part, text: await rewrite(part.text) }
                : part,
            ),
          )
        : await rewrite(content);

      return { ...message, content: rewritten };
    }),
  );
}
