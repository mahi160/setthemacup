# Gateway cache accounting

The tokens.bd models use Pi's OpenAI-completions adapter, including the upstream Claude model. This is not the native Anthropic adapter.

## Pi 1.10.0 mapping

The adapter reads cache hits in this order: OpenAI's nested cached-token count, DeepSeek's prompt-cache-hit count, then the top-level cached-token count. Missing fields become zero. Explicit zero also stays zero. Cache writes use the nested cache-write count. Uncached input is prompt tokens minus reads and writes, floored at zero.

An Anthropic-only cache-read field is not interpreted by this adapter. The synthetic gateway test exercises the real installed adapter with an injected HTTP response and then writes its normalized result through the real usage recorder.

The recorder stores the normalized cache count unchanged. It does not retain whether the upstream metric was absent. Historical zeros therefore cannot distinguish absent accounting from an explicit cache miss.

## Conclusion and next action

Zero recorded cache reads do not establish zero caching or actual billed cost. The available evidence identifies an accounting ambiguity, not a verified gateway defect. No live gateway request or paid experiment was performed.

Ask the gateway for its documented streaming usage contract or a sanitized usage-only example. Compare that with the adapter mapping before changing model routing, prices or provider compatibility. Any billing conclusion requires gateway billing evidence; local token estimates are insufficient.

Run the gateway test with the documented Pi host test loader. It uses synthetic text and a synthetic credential and never accesses a real account.
