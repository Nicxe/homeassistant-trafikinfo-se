const createConfig = require("@nicxe/semantic-release-config");
const sharedOptions = {
  componentDir: "custom_components/trafikinfo_se",
  manifestPath: "custom_components/trafikinfo_se/manifest.json",
  projectName: "Trafikinfo SE",
  repoSlug: "Nicxe/homeassistant-trafikinfo-se",
  assets: [
    {
      path: "custom_components/trafikinfo_se.zip",
      label: "trafikinfo_se.zip"
    }
  ],
  notifyIssues: false,
};
const config = createConfig(sharedOptions);
const notes = "@semantic-release/release-notes-generator";
const index = config.plugins.findIndex(([name]) => name === notes);
config.plugins[index] = ["./.github/scripts/release-notes.cjs", {
  repo: sharedOptions.repoSlug,
  // Exclusive boundary for the compact format across beta and stable releases.
  since: "a0d78d7cdf7d201ba042ba8b8f9a468d77067530",
  locales: { "the integration": "custom_components/trafikinfo_se/translations" },
  createOptions: compactNotes => createConfig({ ...sharedOptions, compactNotes })
    .plugins.find(([name]) => name === notes)[1]
}];

const githubPlugin = config.plugins.find(
  (plugin) => Array.isArray(plugin) && plugin[0] === "@semantic-release/github"
);

if (githubPlugin?.[1]) {
  githubPlugin[1].successCommentCondition = false;
}

module.exports = config;
