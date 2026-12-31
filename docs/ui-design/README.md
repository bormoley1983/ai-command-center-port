# UI design specifications

Status: **proposed**, 2026-12-18. Owner approval and independent review pending.
These documents describe a visual and interaction direction, not shipped features.
The [product specification](../specification.md), accepted decisions and actual
API contracts govern behavior. The [existing delivery plan](../dev/stylish-ui-plan.md)
defines the UI-0–UI-5 implementation slices and remains in force.

1. [Delivery plan and inventory](delivery.md): sequence, dependencies, evidence and decisions.
2. [Design system](system.md): proposed tokens, reusable elements and interaction rules.
3. [Screen sheets](screens.md): all current surfaces, states and responsive behavior.
4. [Screen template](screen-template.md): copy for every new screen or substantial state.

The [Figma Board sketch](https://www.figma.com/design/ZVDfz5ckQdLc9vFE6bK1Fz) is
an editable, illustrative desktop concept for S03. It is a visual companion,
not an interactive prototype or an approved component library. The Figma file
is external to this repository and pull request; its contents can change
independently of this revision. Owner approval and visual/accessibility review
remain open.

## Direction: “Quiet control”

A dark graphite workspace with a restrained violet signal, crisp typography,
ample breathing room and visible operational state. Information earns attention
through placement, type and spacing; color reinforces meaning. Surface edges and
small accent details lend character without decoration competing with work.
This is a new browser-native design, not a recreation of the Swift app. System
fonts and local assets make it usable offline. Light mode is deferred until its
tokens and contrast are validated; it is not promised by this proposal.

## Provenance and scope

The adjacent Swift checkout was located at `D:/DEV/ai-command-center` (the path
in the request appears truncated), revision `378fd7dad4a053d84dc1ab444d39d24011a690a6`.
Its `Sources/Style.swift` was inspected for the general idea of semantic themes;
no source, palette or layout was copied. The separately pinned historical source
and license are recorded in [source reference](../source-analysis/source-reference.md). The
checkout revision differs from that historical pin; no compatibility is claimed.
The existing port components and [product specification](../specification.md)
are the source for the screens and controls described here. New functionality
must be separately specified and authorized before implementation.
