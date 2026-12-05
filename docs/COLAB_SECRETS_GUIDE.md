# Google Colab Secrets Setup Guide

Never hardcode API keys, Telegram tokens, or `BOX_TOKEN` inside notebooks, YAML configs, or source files.

## Required & Recommended Colab Secrets

In Google Colab, click the **Key icon (Secrets)** in the left sidebar and add:

| Secret Name | Required | Purpose | Where to Obtain |
|---|---|---|---|
| `TELEGRAM_BOT_TOKEN` | **Yes** | Authenticates your Telegram Control Centre bot | [@BotFather](https://t.me/BotFather) `/newbot` |
| `TELEGRAM_OWNER_ID` | **Yes** | Numeric Telegram user ID permitted to control the OS | [@userinfobot](https://t.me/userinfobot) or `@RawDataBot` |
| `XAI_API_KEY` | Recommended (default provider) | xAI (Grok) API for the default `grok-4.7` model, paid per-token | [xAI API keys](https://console.x.ai/team/default/api-keys) |
| `GEMINI_API_KEY` | Recommended (at least 1 LLM key required) | Google Gemini API via `google-genai` SDK | [Google AI Studio](https://aistudio.google.com/apikey) |
| `OPENROUTER_API_KEY` | Recommended | OpenRouter multi-model API | [OpenRouter Keys](https://openrouter.ai/keys) |
| `ANTHROPIC_AUTH_TOKEN` | Recommended | Caffeine inference gateway (`https://inference.caffeine.ai`) | Your Caffeine account token |
| `BOX_TOKEN` | Recommended for Colab | Simular Box Personal Access Key (`cb_...`) | [box.simular.ai/access](https://box.simular.ai/access) |
| `EXA_API_KEY` | Recommended | Exa web & neural search API for Friday & Bond | [exa.ai](https://exa.ai) |
| `SEARCH_API_KEY` | Optional | Serper Google Search API key (falls back to DuckDuckGo + Wikipedia if unset) | [serper.dev](https://serper.dev) |

## Important Colab Toggle

After adding each secret in Colab's left-hand Secrets panel, toggle **Notebook access ON** for every secret you want the runtime to read.

## Verification

Stage 3 of `Personal_Multi_Agent_OS_Colab.ipynb` prints only `True/False` presence flags (`secrets.status_summary()`), never secret values.
