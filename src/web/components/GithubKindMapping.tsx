import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, X } from "lucide-react";
import {
  DEFAULT_GITHUB_KIND_RULES, GithubKindRulesSchema, MAX_GITHUB_KIND_LABEL_LENGTH,
  MAX_GITHUB_KIND_RULES, type GithubIssuesConfig,
} from "@shared/task-source.ts";
import { BACKLOG_TASK_KINDS, TASK_KIND_INFO } from "@shared/task.ts";
import type { TaskKind } from "@shared/types.ts";
import { Icon } from "./Icon.tsx";
import { Tooltip } from "./Tooltip.tsx";

type Mapping = GithubIssuesConfig["kindMapping"];

export function GithubKindMapping({ mapping, onChange }: {
  mapping: Mapping;
  onChange: (mapping: Mapping) => void;
}) {
  const [newLabel, setNewLabel] = useState("");
  const [error, setError] = useState("");
  const [adding, setAdding] = useState(false);
  const newLabelInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (adding) newLabelInput.current?.focus();
  }, [adding]);

  function update(rules: Mapping["rules"]) {
    const parsed = GithubKindRulesSchema.safeParse(rules);
    if (!parsed.success) {
      setError(parsed.error.issues[0]!.message);
      return null;
    }
    setError("");
    onChange({ ...mapping, rules: parsed.data });
    return parsed.data;
  }

  function move(from: number, to: number) {
    const rules = [...mapping.rules];
    const [rule] = rules.splice(from, 1);
    rules.splice(to, 0, rule!);
    update(rules);
  }

  function addRule() {
    if (!update([...mapping.rules, { label: newLabel, kind: "ship" }])) return;
    setNewLabel("");
    setAdding(false);
  }

  return (
    <details className="ts-kind-mapping">
      <Tooltip label="Show the GitHub label rules for this source">
        <summary>
          <strong>Advanced</strong>
          <span className="settings-hint">Label mapping {mapping.enabled ? "on" : "off"}</span>
        </summary>
      </Tooltip>
      <div className="ts-kind-mapping-body">
        <label className="alert-row">
          <Tooltip label="Choose task kind from matching GitHub labels">
            <input type="checkbox" checked={mapping.enabled}
              onChange={(event) => onChange({ ...mapping, enabled: event.target.checked })} />
          </Tooltip>
          <span>Map GitHub labels to task kinds</span>
        </label>
        <p className="settings-hint">
          The first matching rule wins. Full label names match regardless of case, even with Copy labels off.
          Issues with no match use the source’s default kind.
        </p>
        <fieldset disabled={!mapping.enabled} aria-label="Ordered label rules">
          {mapping.rules.map(({ label, kind }, index) => (
            <div className="ts-kind-rule" key={label}>
              <Tooltip label="GitHub label this rule matches">
                <input className="field-input mono" defaultValue={label} maxLength={MAX_GITHUB_KIND_LABEL_LENGTH}
                  aria-label={`GitHub label ${label}`}
                  onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
                  onBlur={(event) => {
                    const next = event.currentTarget.value;
                    if (next === label) return;
                    const rules = update(mapping.rules.map((rule, position) => position === index ? { ...rule, label: next } : rule));
                    event.currentTarget.value = rules?.[index]?.label ?? label;
                  }} />
              </Tooltip>
              <Tooltip label="Task kind assigned when this rule wins">
                <select className="harnesses-select" aria-label={`Task kind for ${label}`} value={kind}
                  onChange={(event) => {
                    const next = event.currentTarget.value as TaskKind;
                    update(mapping.rules.map((rule, position) => position === index ? { ...rule, kind: next } : rule));
                  }}>
                  {BACKLOG_TASK_KINDS.map(value => <option key={value} value={value}>{TASK_KIND_INFO[value].label}</option>)}
                </select>
              </Tooltip>
              <div className="ts-kind-rule-actions">
                <Tooltip label={`Move ${label} up`}>
                  <button className="btn" type="button" disabled={index === 0} aria-label={`Move ${label} up`}
                    onClick={() => move(index, index - 1)}><Icon icon={ArrowUp} size="sm" /></button>
                </Tooltip>
                <Tooltip label={`Move ${label} down`}>
                  <button className="btn" type="button" disabled={index === mapping.rules.length - 1} aria-label={`Move ${label} down`}
                    onClick={() => move(index, index + 1)}><Icon icon={ArrowDown} size="sm" /></button>
                </Tooltip>
                <Tooltip label={`Remove ${label} rule`}>
                  <button className="btn" type="button" aria-label={`Remove ${label} rule`}
                    onClick={() => update(mapping.rules.filter((_, position) => position !== index))}><Icon icon={X} size="sm" /></button>
                </Tooltip>
              </div>
            </div>
          ))}
          <div className="ts-actions">
            {adding && (
              <Tooltip label="Full GitHub label name for the new rule">
                <input ref={newLabelInput} className="field-input mono" maxLength={MAX_GITHUB_KIND_LABEL_LENGTH}
                  value={newLabel} aria-label="New GitHub label"
                  onChange={(event) => setNewLabel(event.currentTarget.value)}
                  onKeyDown={(event) => { if (event.key === "Enter") addRule(); }} />
              </Tooltip>
            )}
            <Tooltip label="Add a GitHub label rule">
              <button className="btn" type="button" disabled={mapping.rules.length >= MAX_GITHUB_KIND_RULES}
                onClick={() => adding ? addRule() : setAdding(true)}>{adding ? "Add rule" : "+ Add rule"}</button>
            </Tooltip>
            <Tooltip label="Restore the starter rules and their order">
              <button className="btn" type="button"
                onClick={() => update(DEFAULT_GITHUB_KIND_RULES.map(rule => ({ ...rule })))}>Reset to defaults</button>
            </Tooltip>
          </div>
        </fieldset>
        {error && <p className="settings-error" role="alert">{error}</p>}
      </div>
    </details>
  );
}
