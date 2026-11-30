//! Jira Cloud as the user, for the Jira and Bom dia plugins. The API token
//! lives in the system's credential store with the other integrations; the
//! interface sends the site and e-mail it keeps and never sees the token.

use std::time::Duration;

use serde_json::Value;

const TIMEOUT: Duration = Duration::from_secs(20);

fn agent() -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into()
}

/// Only Jira's REST API, so the token goes nowhere else on the site.
fn valid_path(path: &str) -> bool {
    path.starts_with("/rest/api/3/") && !path.contains("..") && !path.contains("://")
}

/// What Jira said went wrong, from its error body.
fn error_message(status: u16, json: &Value) -> String {
    if status == 401 || status == 403 {
        return "O Jira recusou o e-mail ou o token. Confira os dois em Configurações › Integrações."
            .into();
    }
    let mut parts: Vec<String> = json
        .get("errorMessages")
        .and_then(Value::as_array)
        .map(|m| {
            m.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    if let Some(errors) = json.get("errors").and_then(Value::as_object) {
        parts.extend(errors.values().filter_map(|v| v.as_str().map(String::from)));
    }
    if parts.is_empty() {
        if status == 404 {
            return "O Jira não encontrou o que foi pedido.".into();
        }
        return format!("O Jira respondeu {status}.");
    }
    parts.join(" ")
}

/// One call to Jira's REST API. An answer without a body comes back as null.
pub fn request(
    site: &str,
    email: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<Value, String> {
    if !valid_path(path) {
        return Err("caminho inválido".into());
    }
    let (base, auth) = crate::integrations::target("jira", Some(site), Some(email))?;
    let url = format!("{base}{path}");
    let agent = agent();
    let payload = body.map(Value::to_string).unwrap_or_else(|| "{}".into());
    let sent = match method {
        "GET" => agent
            .get(&url)
            .header("Authorization", &auth)
            .header("Accept", "application/json")
            .header("User-Agent", "Shellhive")
            .call(),
        "POST" | "PUT" => {
            let req = if method == "POST" {
                agent.post(&url)
            } else {
                agent.put(&url)
            };
            req.header("Authorization", &auth)
                .header("Accept", "application/json")
                .header("User-Agent", "Shellhive")
                .content_type("application/json")
                .send(payload)
        }
        other => return Err(format!("método não suportado: {other}")),
    };
    let resp = sent.map_err(|e| format!("Não consegui falar com o Jira: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp
        .into_body()
        .read_to_string()
        .map_err(|e| e.to_string())?;
    let json = if text.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::String(text))
    };
    if status >= 400 {
        return Err(error_message(status, &json));
    }
    Ok(json)
}

#[tauri::command]
pub async fn jira_call(
    method: String,
    path: String,
    body: Option<Value>,
    site: String,
    email: String,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        request(&site, &email, &method, &path, body.as_ref())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sends_the_token_only_to_the_rest_api() {
        assert!(valid_path("/rest/api/3/issue/VK-1"));
        assert!(valid_path("/rest/api/3/search/jql"));
        assert!(!valid_path("/wiki/rest/api/content"));
        assert!(!valid_path("/rest/api/3/../../secure"));
        assert!(!valid_path("https://evil/rest/api/3/"));
    }

    #[test]
    fn reads_jira_error_bodies() {
        let body = json!({ "errorMessages": ["A issue não existe."], "errors": { "priority": "Prioridade inválida." } });
        assert_eq!(
            error_message(400, &body),
            "A issue não existe. Prioridade inválida."
        );
        assert_eq!(error_message(500, &Value::Null), "O Jira respondeu 500.");
        assert!(error_message(401, &body).contains("recusou"));
    }
}
