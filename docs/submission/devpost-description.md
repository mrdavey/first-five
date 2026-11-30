# First Five

First Five helps browser game developers see how an AI player experiences an early build. Give it a playable URL and optional controls. It learns from visible screens, plays through a batch of scenarios, and returns a report with links into recorded gameplay.

## How it works

The Web/Chrome controller uses Firebase AI Logic for on-device play and cloud investigation. New runs allow cloud fallback with gameplay screenshots and selected frames for investigation. Developers can turn off frame sharing before starting. Videos stay local. Cloud Gemini reviews structured summaries, can request follow-up plays within the developer’s budget, and cites recorded actions when reporting a finding. Developers can inspect each citation in its video and compare the before and after frames.

## Work completed during the hackathon

We built the controller, isolated Chrome runner, Firebase inference adapter, scenario planner, cloud investigator, saved-run recovery, and evidence viewer during the contest. We also built original keyboard and mouse fixtures, including a deliberately broken Help dialog and its clean control. The automated regression suite uses deterministic model responses to exercise both fixtures.

On Chrome 158, the device-only probe used the v4 configuration from the [hackathon FAQ](https://firebasehybridaihackathon.devpost.com/details/faqs). Chrome reported the Gemma 4 Prompt API available with model component version `2026.11.3.1140`. Ten screenshot-driven decisions ran on-device and each moved the visible tile. The probe used no cloud calls.

During an earlier live test of the external game *Excuse Me*, all 20 scored attempts reached gameplay. Across two discovery attempts, the scored batch and one follow-up, the player applied 388 on-device inputs. Cloud Gemini returned zero findings. Eight attempts ended on invalid model output, and the player never pressed Shift during the requested sprint test. This historical run used the earlier Chrome model configuration.

## Try it

Follow the [local setup and sample game instructions](../setup.md). The game and controller run locally. Live reports use Firebase AI Logic with App Check and available Gemini quota. The [third-party notices](third-party-notices.md) describe the SDKs and tooling.
