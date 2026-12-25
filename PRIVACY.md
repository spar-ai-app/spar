# Privacy

The spar command-line tool collects nothing.

- It runs the official Claude Code and Codex CLIs on your computer, signed in with your own accounts. Your prompts go from your computer to Anthropic and OpenAI under your own accounts and their privacy policies. spar never sees your passwords or sign-in tokens.
- If you choose Grok (via Cursor), that player’s prompts, including any attached text and peer replies in them, go to Cursor and xAI. In chat app, phone and web runs that includes recalled text and attached project files. In a code match that includes the text of tracked files inside `--write-scope`, except private and generated files. If Grok's first diff is refused, that diff and the reason go back for one second try. If the project's test failed on the copy with that diff, up to 6,000 characters of what it printed go along, with the paths of your computer shortened. Those characters can hold text from other files of the project. Spar holds the diff or the output back when it looks like it holds a password or key, and output also when it holds a line of a file such as `mcp.json`.
- If you choose an OpenRouter model, spar sends that side's prompts to OpenRouter with your own key, and looks up OpenRouter's public model list to estimate cost. That's covered by [OpenRouter's privacy policy](https://openrouter.ai/privacy).
- No analytics, no tracking, no accounts with us. Apart from OpenRouter when you pick it, spar makes no network requests of its own.
- Match reports you save with `--save` stay in your folder.

The landing page is static, served by GitHub Pages, loads nothing from other sites, and sets no cookies. GitHub may log visits under [its privacy statement](https://docs.github.com/site-policy/privacy-policies/github-privacy-statement).

Questions: sumer@mercedesandsingh.com
1703536 Alberta Ltd. (MASIV), Calgary, Alberta
