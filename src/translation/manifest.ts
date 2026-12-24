import manifest from "../../package.json" with { type: "json" }

export const configurationProperties = manifest.contributes.configuration.properties

export const profileDefaults = configurationProperties["commentTranslatePlus.service.profiles"].items.properties
