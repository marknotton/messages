# Home Assistant

## Events in

1. Pick a long random webhook id. It acts as the password on HA's side.
2. In messages, Settings, Webhooks: add `http://<nas>:8123/api/webhook/<id>`. Tick "include message text" only if your automation reads it.

You get `message.received`, `connection.needs_pairing` and `send.awaiting_confirmation`. Payload: `{ id, type, at, data: { conversationId, conversation, sender, body?, sendId?, recipient? } }`.

```yaml
automation:
  - alias: WhatsApp events
    triggers:
      - trigger: webhook
        webhook_id: !secret messages_webhook_id
        allowed_methods: [POST]
        local_only: true
    mode: queued
    actions:
      - choose:
          - conditions: "{{ trigger.json.type == 'connection.needs_pairing' }}"
            sequence:
              - action: notify.mobile_app_your_phone
                data:
                  message: WhatsApp needs re-pairing
          - conditions: "{{ trigger.json.type == 'send.awaiting_confirmation' }}"
            sequence:
              - action: notify.mobile_app_your_phone
                data:
                  title: "Send to {{ trigger.json.data.recipient }}?"
                  message: "{{ trigger.json.data.body }}"
                  data:
                    actions:
                      - action: "MSG_SEND_{{ trigger.json.data.sendId }}"
                        title: Send
          - conditions: >-
              {{ trigger.json.type == 'message.received'
                 and trigger.json.data.sender is search('Lizzie')
                 and trigger.json.data.body | default('') is search('when.*home', ignorecase=true) }}
            sequence:
              - action: rest_command.messages_draft
                data:
                  conversation: "{{ trigger.json.data.conversationId }}"
                  key: "ha-{{ trigger.json.id }}-reply"
                  text: "Wrapping up, I'll be home soon"
```

The last branch only drafts, which then triggers the confirm notification. It needs sending enabled, test mode off and that chat on the allowlist. A Teamwork lookup to fill in the time is not built.

## Confirming from the notification

Create two tokens: one with `send:draft`, one with `send:confirm`. In `secrets.yaml` store each as `Bearer msg_…`.

```yaml
rest_command:
  messages_draft:
    url: http://<nas>:8787/api/v1/sends
    method: POST
    content_type: application/json
    headers:
      authorization: !secret messages_draft_token
    payload: '{"conversationId": {{ conversation }}, "body": {{ text | to_json }}, "idempotencyKey": "{{ key }}"}'
  messages_confirm:
    url: "http://<nas>:8787/api/v1/sends/{{ id }}/confirm"
    method: POST
    headers:
      authorization: !secret messages_confirm_token

automation:
  - alias: WhatsApp confirm send
    triggers:
      - trigger: event
        event_type: mobile_app_notification_action
    conditions: "{{ trigger.event.data.action.startswith('MSG_SEND_') }}"
    actions:
      - action: rest_command.messages_confirm
        data:
          id: "{{ trigger.event.data.action.split('_')[-1] }}"
```

Not yet tried on a live Home Assistant.
