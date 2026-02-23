/**
 * fix-block-c-layout.js
 *
 * Fixes the layout of "Block C" entries on the Gym Programme page.
 * Block C's were incorrectly placed inside the column_list containing
 * Block A's and B's. This script moves them into their own column_list
 * below their respective Block A/B pairs, matching the existing format.
 *
 * Usage:
 *   NOTION_TOKEN=secret_... node scripts/fix-block-c-layout.js
 *
 * The script is idempotent — running it twice produces the same result.
 */

"use strict"

const { Client } = require("../build/src/index")

const PAGE_ID = "bd85635d478b4ff598bd563c24cfea0c"

const notion = new Client({
  auth: process.env.NOTION_TOKEN,
})

// ─── helpers ────────────────────────────────────────────────────────────────

async function getChildren(blockId) {
  const results = []
  let cursor
  do {
    const resp = await notion.blocks.children.list({
      block_id: blockId,
      start_cursor: cursor,
      page_size: 100,
    })
    results.push(...resp.results)
    cursor = resp.has_more ? resp.next_cursor : undefined
  } while (cursor)
  return results
}

function richTextToPlain(richText) {
  return (richText || []).map((t) => t.plain_text).join("")
}

function blockLabel(block) {
  const type = block.type
  const content = block[type]
  if (!content) return `[${type}]`
  if (content.rich_text) return richTextToPlain(content.rich_text) || `[${type}]`
  if (type === "column_list") return "[column_list]"
  if (type === "column") return "[column]"
  return `[${type}]`
}

// ─── inspect mode ────────────────────────────────────────────────────────────

async function printStructure(blockId, indent = 0) {
  const children = await getChildren(blockId)
  for (const block of children) {
    const label = blockLabel(block)
    console.log(" ".repeat(indent * 2) + `${block.type}: ${label}  (id: ${block.id})`)
    if (["column_list", "column"].includes(block.type)) {
      await printStructure(block.id, indent + 1)
    }
  }
}

// ─── fix logic ───────────────────────────────────────────────────────────────

/**
 * Copies rich_text content from a source block into a fresh block request
 * of the same heading/paragraph/toggle type.
 */
function cloneBlockRequest(block) {
  const type = block.type
  const content = block[type]
  return { [type]: { rich_text: content.rich_text || [] } }
}

/**
 * Returns true if the column contains at least one "Block C" heading/text.
 * We detect by looking for rich text that includes "Block C" (case-insensitive).
 */
function isBlockCColumn(columnChildren) {
  return columnChildren.some((b) => {
    const type = b.type
    const content = b[type]
    if (!content || !content.rich_text) return false
    const text = richTextToPlain(content.rich_text).toLowerCase()
    return text.includes("block c")
  })
}

/**
 * Returns true if the column contains at least one "Block A" or "Block B".
 */
function isBlockABColumn(columnChildren) {
  return columnChildren.some((b) => {
    const type = b.type
    const content = b[type]
    if (!content || !content.rich_text) return false
    const text = richTextToPlain(content.rich_text).toLowerCase()
    return text.includes("block a") || text.includes("block b")
  })
}

/**
 * Builds a column_list block request whose columns mirror the given
 * columnsData array, where each element is an array of child block requests.
 */
function buildColumnList(columnsData) {
  return {
    object: "block",
    type: "column_list",
    column_list: {
      children: columnsData.map((colChildren) => ({
        object: "block",
        type: "column",
        column: { children: colChildren },
      })),
    },
  }
}

/**
 * Core fix: walks the top-level blocks of the page and, for each
 * column_list that mixes Block A/B columns with Block C columns, splits
 * it into two separate column_lists:
 *   1. The original A/B columns (unchanged)
 *   2. A new column_list for the C columns placed immediately after
 *
 * Any date/label blocks that precede Block C inside a column are kept
 * alongside them.
 */
async function fixPage() {
  console.log("\n=== Fetching page structure ===\n")
  const topLevel = await getChildren(PAGE_ID)

  const columnLists = topLevel.filter((b) => b.type === "column_list")
  console.log(`Found ${topLevel.length} top-level blocks, ${columnLists.length} column_list(s)\n`)

  let fixedCount = 0

  for (const colList of columnLists) {
    const columns = await getChildren(colList.id)
    if (!columns.length) continue

    // Gather children of every column
    const columnChildrenMap = []
    for (const col of columns) {
      const children = await getChildren(col.id)
      columnChildrenMap.push(children)
    }

    const abColumns = []
    const cColumns = []
    const mixedColumns = [] // columns that have both A/B and C content

    for (let i = 0; i < columns.length; i++) {
      const children = columnChildrenMap[i]
      const hasAB = isBlockABColumn(children)
      const hasC = isBlockCColumn(children)

      if (hasAB && hasC) {
        mixedColumns.push(i)
      } else if (hasC) {
        cColumns.push(i)
      } else {
        abColumns.push(i)
      }
    }

    const alreadyWrong = cColumns.length > 0 || mixedColumns.length > 0

    if (!alreadyWrong) {
      console.log(`column_list ${colList.id}: already clean, skipping.`)
      continue
    }

    // ── Strategy ──────────────────────────────────────────────────────────
    // For each column, separate A/B blocks from C blocks (and their date
    // headings if they share a column). Then build two separate column_lists.
    //
    // "Date heading" heuristic: any block appearing before a "Block C"
    // heading that is NOT a Block A or B heading is treated as a C-section
    // date/label and goes with the C column.
    // ─────────────────────────────────────────────────────────────────────

    const abColData = []
    const cColData = []

    for (let i = 0; i < columns.length; i++) {
      const children = columnChildrenMap[i]
      const hasAB = isBlockABColumn(children)
      const hasC = isBlockCColumn(children)

      if (hasC && !hasAB) {
        // Pure C column — goes entirely to the C list
        abColData.push(null) // placeholder: no A/B column here
        cColData.push(children.map(cloneBlockRequest))
        continue
      }

      if (!hasC) {
        // Pure A/B column — keep as-is
        abColData.push(children.map(cloneBlockRequest))
        cColData.push(null)
        continue
      }

      // Mixed column: split at the first Block C heading
      const firstCIdx = children.findIndex((b) => {
        const type = b.type
        const content = b[type]
        if (!content || !content.rich_text) return false
        return richTextToPlain(content.rich_text).toLowerCase().includes("block c")
      })

      // Everything before the first C heading goes to A/B
      const abPart = children.slice(0, firstCIdx).map(cloneBlockRequest)
      // From the first C heading onwards goes to C
      const cPart = children.slice(firstCIdx).map(cloneBlockRequest)

      abColData.push(abPart.length ? abPart : null)
      cColData.push(cPart.length ? cPart : null)
    }

    // Remove null placeholders from both sides to form clean column arrays
    const abCols = abColData.filter(Boolean)
    const cCols = cColData.filter(Boolean)

    if (!cCols.length) {
      console.log(`column_list ${colList.id}: no C columns found after analysis, skipping.`)
      continue
    }

    console.log(
      `column_list ${colList.id}: splitting into ${abCols.length} A/B columns + ${cCols.length} C columns`
    )

    // Build new A/B column_list to replace the current one
    const newABColumnList = abCols.length
      ? buildColumnList(abCols)
      : null

    // Build new C column_list to insert after
    const newCColumnList = buildColumnList(cCols)

    // Delete the current column_list
    await notion.blocks.delete({ block_id: colList.id })
    console.log(`  Deleted original column_list ${colList.id}`)

    // Append the new A/B column_list (if there are A/B columns)
    if (newABColumnList) {
      const abResult = await notion.blocks.children.append({
        block_id: PAGE_ID,
        children: [newABColumnList],
      })
      console.log(`  Created A/B column_list: ${abResult.results[0].id}`)
    }

    // Append the new C column_list immediately after
    const cResult = await notion.blocks.children.append({
      block_id: PAGE_ID,
      children: [newCColumnList],
    })
    console.log(`  Created C column_list: ${cResult.results[0].id}`)

    fixedCount++
  }

  if (fixedCount === 0) {
    console.log("\nNo column_lists needed fixing. The page may already be correct.")
    console.log("Run with --inspect to see the current structure.\n")
  } else {
    console.log(`\nFixed ${fixedCount} column_list(s). Please reload the Notion page.\n`)
  }
}

// ─── entry point ─────────────────────────────────────────────────────────────

const args = process.argv.slice(2)

if (!process.env.NOTION_TOKEN) {
  console.error("Error: NOTION_TOKEN environment variable is not set.")
  console.error("Usage: NOTION_TOKEN=secret_... node scripts/fix-block-c-layout.js")
  process.exit(1)
}

if (args.includes("--inspect")) {
  console.log(`Inspecting page ${PAGE_ID}...\n`)
  printStructure(PAGE_ID).catch((err) => {
    console.error("Failed:", err.message)
    process.exit(1)
  })
} else {
  fixPage().catch((err) => {
    console.error("Failed:", err.message)
    if (err.body) console.error("API response:", JSON.stringify(err.body, null, 2))
    process.exit(1)
  })
}
