# HW Design Review — Privacy Policy

_Effective: 9 December 2026_

HW Design Review ("the app") is an Atlassian Forge app for Jira and Confluence Cloud. It reviews
power-electronics designs (a BOM CSV and design parameters on a Jira work item) and publishes the
results to Jira and Confluence. It was built by an independent developer for Atlassian Codegeist 2026.

## Where the app runs

The app runs entirely on Atlassian's Forge platform ("Runs on Atlassian"). It has **no external
servers and makes no calls outside Atlassian** (the app declares no egress). The developer has no
access to your site's content.

## What the app reads

Only when a user (or the Rovo agent on a user's behalf) runs one of its actions, or when a CSV is
attached to a work item:

- Jira work items: summary, description, labels, attachments (CSV files only), sub-tasks, issue
  links and Confluence page links.
- Confluence pages: a specification page linked from the work item, and pages titled
  "Derating policy" and "Approved parts library" if your site has them.

## What the app writes

Only into your own Atlassian site, and only through visible actions:

- Jira: review comments, sub-tasks or bugs for findings, a work item property `hw-review`
  (review status and finding counts, used by JQL and the workflow validator), and — only with the
  "Try with a sample design" action — sample CSV attachments and sample design parameters.
- Confluence: report pages, and (sample design only) the two example pages above.

## Personal data

The app does **not** store personal data. It keeps no copy of your content outside your site,
uses no Forge storage, and stores no Atlassian account IDs. The `hw-review` property holds only
review results (status, counts, file name, timestamp).

Conversations with the Rovo agent are processed by Atlassian Rovo under Atlassian's own terms and
privacy policy. Forge platform logs (errors such as "work item has no BOM") are kept by Atlassian
and visible to the app developer for troubleshooting.

## Removing data

Uninstalling the app stops all processing. Comments, pages, sub-tasks and properties it created
stay in your site as normal Jira/Confluence content and can be deleted like any other content.

## Contact

Questions: https://github.com/RenatTOP/hw-review-agent/issues
