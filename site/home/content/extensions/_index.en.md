---
title: "Extension Marketplace"
description: "Find extensions for AGW Desktop and Server, review installation instructions, and download ZIP packages."
outputs: [HTML, markdown]
weight: 10
translationKey: extensions
type: extensions
layout: landing
icon: fa-solid fa-puzzle-piece
guide: https://docs.agw-ai.dev/docs/guides/extensions/
guide_label: Installation guide
download: Download ZIP
bundled: Bundled
bundled_hint: Included with AGW Desktop
all: All
filter: Filter by installation target
type_filter: Extension type
all_types: All types
extension_types:
  - {id: themes, name: Theme}
  - {id: file-viewers, name: File viewer}
  - {id: views, name: View}
  - {id: commands, name: Command}
  - {id: integrations, name: Integration}
  - {id: notifications, name: Notification channel}
  - {id: event-handlers, name: Event handler}
results: Results
empty: No matching extensions
reset: Clear search and filters
metadata: Extension details
version: Version
target: Target
size: Package size
identifier: Extension ID
groups:
  - id: desktop
    target: 2
    name: Desktop
  - id: server
    target: 1
    name: Server
  - id: combined
    target: 3
    name: Desktop + Server
---
