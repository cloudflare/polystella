---
---

Add Constellation's shared AI capacity: one place that decides who may call the AI next, for people who wait and background jobs together. It protects the users' share of slots, requests and tokens, gives every project, job and target locale its turn, and never exceeds a limit after a crash. It runs in a SQLite table on Node and in a Durable Object on Workers, behind the new `/cloudflare/jobs` entry point. Nothing uses it yet.
