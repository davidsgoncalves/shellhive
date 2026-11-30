//! Jira for the Bom dia plugin: the user's open issues and the ones they moved
//! on a past day, read with the credentials of Configurações › Integrações.

use std::path::PathBuf;

use serde_json::{json, Value};

/// What older versions kept in their own file, before the token moved to the
/// system's credential store.
#[derive(serde::Deserialize)]
struct Credentials {
    site: String,
    email: String,
    token: String,
}

#[derive(serde::Serialize)]
pub struct Account {
    pub site: String,
    pub email: String,
}
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Issue {
    pub key: String,
    pub summary: String,
    pub status: String,
    /// Jira's status category: `new`, `indeterminate` or `done`.
    pub category: Option<String>,
    pub url: String,
}

#[derive(serde::Serialize)]
pub struct JiraDay {
    pub account: Account,
    /// Assigned to the user and not done.
    pub open: Vec<Issue>,
    /// Moved by the user on the day asked for.
    pub moved: Vec<Issue>,
}

fn old_file() -> Option<PathBuf> {
    Some(crate::paths::data_dir()?.join("welcome-jira.json"))
}

/// Moves the token Bom dia kept in its own file into the credential store,
/// unless one is there already, and deletes the file. Returns the site and
/// e-mail for the interface to keep.
#[tauri::command]
pub fn jira_import_welcome() -> Option<Account> {
    let path = old_file()?;
    let old: Credentials = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    if !crate::integrations::has_secret("jira") {
        crate::integrations::integration_secret_set("jira".into(), old.token).ok()?;
    }
    let _ = std::fs::remove_file(&path);
    Some(Account {
        site: old.site,
        email: old.email,
    })
}

fn issues(answer: &Value, site: &str) -> Vec<Issue> {
    answer["issues"]
        .as_array()
        .map(|list| {
            list.iter()
                .filter_map(|i| {
                    let key = i["key"].as_str()?.to_string();
                    let f = &i["fields"];
                    Some(Issue {
                        summary: f["summary"].as_str().unwrap_or_default().into(),
                        status: f["status"]["name"].as_str().unwrap_or_default().into(),
                        category: f["status"]["statusCategory"]["key"]
                            .as_str()
                            .map(Into::into),
                        url: format!("https://{site}/browse/{key}"),
                        key,
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn search(site: &str, email: &str, jql: &str) -> Result<Vec<Issue>, String> {
    let body = json!({ "jql": jql, "maxResults": 50, "fields": ["summary", "status"] });
    let answer = super::jira::request(site, email, "POST", "/rest/api/3/search/jql", Some(&body))?;
    Ok(issues(&answer, &host(site)))
}

fn host(site: &str) -> String {
    site.trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .trim_end_matches('/')
        .to_string()
}

fn is_date(d: &str) -> bool {
    d.len() == 10 && d.chars().all(|c| c.is_ascii_digit() || c == '-')
}

/// The user's open issues and the ones they moved between `day` and `next`
/// (YYYY-MM-DD), or None while Jira is not set up.
#[tauri::command]
pub async fn welcome_jira(
    day: String,
    next: String,
    site: String,
    email: String,
) -> Result<Option<JiraDay>, String> {
    if !is_date(&day) || !is_date(&next) {
        return Err("data inválida".into());
    }
    if site.trim().is_empty() || email.trim().is_empty() || !crate::integrations::has_secret("jira")
    {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let moved_jql =
            format!("status CHANGED BY currentUser() DURING (\"{day}\", \"{next}\") ORDER BY updated DESC");
        let (open, moved) = std::thread::scope(|s| {
            let open = s.spawn(|| {
                search(
                    &site,
                    &email,
                    "assignee = currentUser() AND statusCategory != Done ORDER BY status ASC, updated DESC",
                )
            });
            let moved = s.spawn(|| search(&site, &email, &moved_jql));
            (open.join(), moved.join())
        });
        let open = open.map_err(|_| "busca do Jira falhou".to_string())??;
        let moved = moved.map_err(|_| "busca do Jira falhou".to_string())??;
        Ok(Some(JiraDay {
            account: Account {
                site: host(&site),
                email: email.trim().to_string(),
            },
            open,
            moved,
        }))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_the_issues_of_a_search() {
        let answer = json!({ "issues": [
            { "key": "VK-1", "fields": { "summary": "Tela nova", "status": { "name": "Code Review", "statusCategory": { "key": "indeterminate" } } } },
            { "fields": { "summary": "sem chave" } }
        ] });
        assert_eq!(
            issues(&answer, "acme.atlassian.net"),
            vec![Issue {
                key: "VK-1".into(),
                summary: "Tela nova".into(),
                status: "Code Review".into(),
                category: Some("indeterminate".into()),
                url: "https://acme.atlassian.net/browse/VK-1".into(),
            }]
        );
        assert!(issues(&json!({}), "acme.atlassian.net").is_empty());
    }
}
