import { access, readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const skillDir = path.join(root, "skills", "monochrome-particle")
const skillPath = path.join(skillDir, "SKILL.md")
const examplePath = path.join(skillDir, "examples", "MonochromeDotsBackground.tsx")
const agentMetadataPath = path.join(skillDir, "agents", "openai.yaml")

const failures = []

function expect(condition, message) {
  if (!condition) failures.push(message)
}

async function walk(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = []

  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue
    const absolutePath = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walk(absolutePath)))
    } else {
      files.push(absolutePath)
    }
  }

  return files
}

function validateFrontmatter(skill) {
  const match = skill.match(/^---\n([\s\S]*?)\n---\n/)
  expect(match, "SKILL.md must start with YAML frontmatter")
  if (!match) return

  const frontmatter = match[1]
  const topLevelKeys = [...frontmatter.matchAll(/^([a-z][a-z0-9_-]*):/gm)].map((entry) => entry[1])
  expect(topLevelKeys.length === 2, "SKILL.md frontmatter must contain exactly two top-level keys")
  expect(topLevelKeys.includes("name"), "SKILL.md frontmatter must include name")
  expect(topLevelKeys.includes("description"), "SKILL.md frontmatter must include description")
  expect(
    /^name:\s*monochrome-particle\s*$/m.test(frontmatter),
    "SKILL.md name must match the skill directory",
  )
  expect(
    /^description:\s*(?:\S|[>|])/m.test(frontmatter),
    "SKILL.md description must not be empty",
  )
  const description = frontmatter
    .slice(frontmatter.indexOf("description:") + "description:".length)
    .replace(/^\s*[>|]-?\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
  expect(description.length <= 1024, "SKILL.md description must be at most 1024 characters")
}

function validateAgentMetadata(metadata) {
  expect(/^interface:\s*$/m.test(metadata), "agents/openai.yaml must contain interface")

  const displayName = metadata.match(/^\s{2}display_name:\s*"([^"]+)"\s*$/m)?.[1]
  const shortDescription = metadata.match(/^\s{2}short_description:\s*"([^"]+)"\s*$/m)?.[1]
  const defaultPrompt = metadata.match(/^\s{2}default_prompt:\s*"([^"]+)"\s*$/m)?.[1]

  expect(displayName === "Monochrome Particle", "display_name must describe the skill")
  expect(
    Boolean(shortDescription && shortDescription.length >= 25 && shortDescription.length <= 64),
    "short_description must be 25–64 characters",
  )
  expect(
    Boolean(defaultPrompt?.includes("$monochrome-particle")),
    "default_prompt must explicitly mention $monochrome-particle",
  )
}

function validateContract(example) {
  const props = ["colors", "speed", "direction", "density", "pointSize", "opacity", "zoom"]
  for (const prop of props) {
    expect(new RegExp(`\\b${prop}\\?:`).test(example), `example must expose the ${prop} prop`)
  }

  const uniforms = [
    "uColorStart",
    "uColorMid",
    "uColorEnd",
    "uFlowDirection",
    "uPointSizeMultiplier",
    "uOpacityMultiplier",
  ]
  for (const uniform of uniforms) {
    expect(example.includes(uniform), `example must preserve the ${uniform} uniform`)
  }

  expect(
    example.includes("attribute float particleDist;") &&
      example.includes('setAttribute("particleDist"'),
    "example must use particleDist in GLSL and BufferGeometry",
  )
  expect(!example.includes("attribute float distance;"), "example must not declare a distance attribute")
  expect(
    !example.includes('setAttribute("distance"'),
    "example must not register a distance BufferGeometry attribute",
  )

  const forbiddenRuntimeTerms = [
    "SandstormProvider",
    "stormIntensityRef",
    "triggerStorm",
    "contentOpacityFromStormIntensity",
  ]
  for (const term of forbiddenRuntimeTerms) {
    expect(!example.includes(term), `example must remain background-only; found ${term}`)
  }

  expect(
    !/\},\s*\[\s*density(?:\s*,|\s*\])/.test(example),
    "density changes must not recreate the renderer effect",
  )
  expect(
    example.includes("scheduleRebuildRef.current?.()"),
    "density changes must schedule a geometry rebuild",
  )
  expect(
    example.includes("const particleTexture = createCircleTexture()") &&
      example.includes("uTexture: { value: particleTexture }") &&
      example.includes("particleTexture.dispose()"),
    "all layers must share one sprite texture that is disposed once",
  )
  expect(
    example.includes("particleBudget") &&
      example.includes("const budgetSpacing = Math.sqrt") &&
      example.includes("Math.max(config.density, keepProbability)") &&
      example.includes("Math.max(config.spacing, budgetSpacing)"),
    "particle geometry must use area-based per-layer budgets",
  )

  const layerMatches = [
    ...example.matchAll(
      /\{\s*spacing:\s*([\d_]+),\s*density:\s*([\d.]+),\s*layer:\s*\d+,\s*particleBudget:\s*([\d_]+)\s*\}/g,
    ),
  ]
  const layers = layerMatches.map((match) => ({
    spacing: Number(match[1].replaceAll("_", "")),
    density: Number(match[2]),
    budget: Number(match[3].replaceAll("_", "")),
  }))
  expect(layers.length === 5, "example must declare two mobile and three desktop budgeted layers")

  const gridBuffer = Number(example.match(/const GRID_BUFFER = ([\d_]+)/)?.[1].replaceAll("_", ""))
  expect(Number.isFinite(gridBuffer) && gridBuffer <= 240, "grid buffer must remain bounded")

  const verifyViewportBudget = (width, height, activeLayers, densityMultiplier) => {
    const area = (width + gridBuffer * 2) * (height + gridBuffer * 2)
    const totals = activeLayers.reduce((result, layer) => {
      const keepProbability = Math.min(1, Math.max(0, layer.density * densityMultiplier))
      const budgetDensity = Math.max(layer.density, keepProbability)
      const spacing = Math.max(layer.spacing, Math.sqrt((area * budgetDensity) / layer.budget))
      const candidates =
        Math.ceil((width + gridBuffer * 2) / spacing) *
        Math.ceil((height + gridBuffer * 2) / spacing)
      result.candidates += candidates
      result.kept += candidates * keepProbability
      return result
    }, { candidates: 0, kept: 0 })
    const declaredBudget = activeLayers.reduce((total, layer) => total + layer.budget, 0)
    const candidateCeiling = activeLayers.reduce(
      (total, layer) => total + layer.budget / layer.density,
      0,
    )
    expect(
      totals.kept <= declaredBudget * 1.05,
      `${width}x${height} density ${densityMultiplier} kept points must stay within budget`,
    )
    expect(
      totals.candidates <= candidateCeiling * 1.05,
      `${width}x${height} density ${densityMultiplier} candidate arrays must stay bounded`,
    )
  }

  if (layers.length === 5 && Number.isFinite(gridBuffer)) {
    for (const densityMultiplier of [0.05, 1, 3]) {
      verifyViewportBudget(412, 823, layers.slice(0, 2), densityMultiplier)
      verifyViewportBudget(3840, 2160, layers.slice(2), densityMultiplier)
    }
  }
  expect(
    example.includes("cancelAnimationFrame(initFrameId)") &&
      example.includes("cancelAnimationFrame(layoutFrameId)"),
    "both initial layout animation frames must be cancelled on cleanup",
  )
  expect(
    example.includes('matchMedia("(prefers-reduced-motion: reduce)")'),
    "example must provide a reduced-motion static fallback",
  )
  expect(
    example.includes('aria-hidden="true"'),
    "the decorative canvas must be hidden from assistive technology",
  )
}

async function validateLocalLinks(markdownPaths) {
  for (const markdownPath of markdownPaths) {
    const markdown = await readFile(markdownPath, "utf8")
    const links = markdown.matchAll(/!?\[[^\]]*]\(([^)]+)\)/g)

    for (const match of links) {
      const rawTarget = match[1].trim().replace(/^<|>$/g, "")
      const target = rawTarget.split(/\s+["']/)[0]
      if (/^(?:https?:|mailto:|#)/.test(target)) continue

      let decodedTarget
      try {
        decodedTarget = decodeURIComponent(target.split("#")[0])
      } catch {
        failures.push(`${path.relative(root, markdownPath)} has an invalid link: ${target}`)
        continue
      }

      if (!decodedTarget) continue
      const resolvedTarget = path.resolve(path.dirname(markdownPath), decodedTarget)
      try {
        await access(resolvedTarget)
      } catch {
        failures.push(
          `${path.relative(root, markdownPath)} links to missing file ${decodedTarget}`,
        )
      }
    }
  }
}

const [skill, example, agentMetadata, repositoryFiles] = await Promise.all([
  readFile(skillPath, "utf8"),
  readFile(examplePath, "utf8"),
  readFile(agentMetadataPath, "utf8"),
  walk(root),
])

validateFrontmatter(skill)
validateAgentMetadata(agentMetadata)
validateContract(example)
expect(
  skill.includes("## Load Only What The Task Needs"),
  "SKILL.md must route reference loading by task",
)
expect(skill.split("\n").length < 500, "SKILL.md must stay under 500 lines")

await validateLocalLinks(repositoryFiles.filter((file) => file.endsWith(".md")))

if (failures.length > 0) {
  console.error("Skill validation failed:")
  for (const failure of failures) console.error(`- ${failure}`)
  process.exitCode = 1
} else {
  console.log("Skill validation passed.")
}
