# Migration Guide

## Removing travel-time routes

[Trafikverket is ending updates to TravelTimeRoute](https://data.trafikverket.se/news/decommissioning-of-dataset-traveltimeroute-in-openapi). If you have a **Restid på rutt** entry, review your automations before **1 February 2027** and remove the route card before **1 May 2027**. Your incident, road-condition, and traffic-flow entries and cards can stay in place.

| When | What changes |
| --- | --- |
| January 2027 update | Existing routes and saved cards still work. You can rename an entry during January, but you can no longer add a route or switch to another one. The route card disappears from the card picker. |
| 1 February 2027 | Trafikinfo SE stops requesting travel times. The **Travel time**, **Delay**, and **Traffic status** sensors become `unavailable`. Saved cards show a notice without readings or a map. |
| 1 May 2027 | The integration stops loading the route sensors. Each remaining entry stays in your settings without fetching data. A saved card may appear as unknown once an update removes the card type. |

Both changes take effect at midnight in Sweden. The January update handles both deadlines automatically.

**Missed the January warning?** If you still use an older version, update the integration, restart Home Assistant, and refresh your browser. A late update applies the changes for the current date immediately. Follow the steps below even if the sensors are already gone.

### 1. Check what uses each route

Open **Settings > System > Repairs**. Each affected route entry has its own notice. Note the entry name and any listed entity IDs. If you have no notice, look under **Settings > Devices & services > Trafikinfo SE** for existing route entries and their entities.

Check automations, scripts, templates, and dashboards for all three sensors, including any you renamed. Update or remove those references. Traffic-flow sensors report measurements at individual sites and cannot replace route travel times.

### 2. Remove the route from each dashboard

**Dashboards edited in Home Assistant**

Open the dashboard and select **Edit dashboard**.

- If the card shows several routes and you want to keep some for now, edit the card, remove the affected **Travel time** sensor from **Entities**, and select **Save**.
- If you are removing the last route, all routes, or an unknown card, open the card menu and select **Delete**. Confirm the deletion.

**YAML dashboards and unknown cards**

Open the dashboard's YAML file, including any files it references. For a dashboard managed in the UI, you can also use **Edit dashboard > ⋮ > Raw configuration editor** to locate an unknown card. Search for `custom:trafikinfo-se-route-card`.

For example, this saved card shows two routes.

```yaml
type: custom:trafikinfo-se-route-card
entities:
  - sensor.morning_commute
  - sensor.evening_commute
```

To keep only the evening route temporarily, delete the `- sensor.morning_commute` line. If the card also has an `entity:` line pointing to that sensor, remove that line too.

For a single route under `entity:` or `entities:`, remove the entire card block, including its settings. Do the same for an unknown route card, even if it lists several routes. Keep the surrounding view and other cards. Save and refresh the dashboard.

**Keep the shared JavaScript module.** Other Trafikinfo SE cards use `/local/trafikinfo_se/trafikinfo-se-alert-card.js`. If you manage resources manually, keep its `type: module` entry. See [Upgrading the bundled dashboard cards](#upgrading-the-bundled-dashboard-cards) if you still use an older URL.

### 3. Delete the route entry

1. Go to **Settings > Devices & services > Trafikinfo SE**.
2. Open the **⋮** menu next to the route entry you identified and select **Delete**. Check the name and confirm. You cannot add the route back.
3. Repeat for each remaining route. Check that the corresponding notices have cleared in **Repairs**.

Editing a dashboard leaves the route entry and its notice in place. Deleting the entry removes only its own notice and entities. Trafikinfo SE does not edit your dashboards or automations for you.

## Upgrading the bundled dashboard cards

Trafikinfo now installs its dashboard module in `config/www/trafikinfo_se/`, alongside the cached traffic icons. Spook can recognize the directory as dashboard content on its next scan. Existing links to `/local/trafikinfo_se/icons/` continue to work.

- **UI-managed resources.** Restart Home Assistant after the update and reload your browser. The integration updates the existing resource in place.
- **YAML-managed resources.** Change the existing module URL from `/local/trafikinfo-se-alert-card.js` or `/trafikinfo_se-static/trafikinfo-se-alert-card.js` to `/local/trafikinfo_se/trafikinfo-se-alert-card.js`. Keep `type: module`, reload dashboard resources, then refresh the browser.

An older copy at `config/www/trafikinfo-se-alert-card.js` may still serve dashboards that refer to it directly. Future updates go to the new directory.

## Migrating from the separate HACS card

1. Install or update the integration from `Nicxe/homeassistant-trafikinfo-se` in HACS as type **Integration**.
2. Remove `Nicxe/homeassistant-trafikinfo-se-card` from HACS if it is still installed.
3. Keep your existing card configurations and follow the resource instructions above.
4. Hard refresh the browser (or clear frontend cache) after updates.

## Integration users
No change is needed to the integration install flow. Continue using HACS for the integration package.

## Release and rollout process

For maintainers, rollout runs through `dev -> beta -> main`.
After the first merged prerelease, there is a required manual pause where test validation is performed in test-HA before continuing to stable.
