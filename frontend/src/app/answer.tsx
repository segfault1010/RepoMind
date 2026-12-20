import Markdown from "react-markdown";
import highlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";

export default function Answer({ text }: { text: string }) {
  return (
    <div className="markdown">
      <Markdown
        skipHtml
        disallowedElements={["img", "a"]}
        unwrapDisallowed
        rehypePlugins={[highlight]}
      >
        {text}
      </Markdown>
    </div>
  );
}
