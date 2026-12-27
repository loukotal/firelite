use axum::response::Html;

pub async fn console() -> Html<&'static str> {
    Html(include_str!("console.html"))
}
