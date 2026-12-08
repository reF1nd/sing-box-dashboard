import { useEffect, useMemo, useRef, useState, type MouseEventHandler, type PointerEventHandler } from "react";

import { formatDateTime, formatRelativeTime, proxyDisplayType, urlTestDelayTone } from "../api/format";
import { useStream } from "../api/stream";
import { useApi, useIsMobile, useNow } from "../app/context";
import { showError } from "../app/errorStore";
import { useDismiss, usePendingValue } from "../app/hooks";
import { useI18n } from "../app/i18n";
import { Icon } from "../components/Icon";
import { PageHeader } from "../components/PageHeader";
import { StreamStates } from "../components/StreamBanner";
import {
  Badge,
  Button,
  Card,
  CopyValue,
  DataLine,
  DetailSection,
  DetailShell,
  IconButton,
  MenuItem,
  SearchInput,
  Spinner,
  useContextMenu,
} from "../components/ui";
import type { Group, GroupItem } from "../gen/daemon/started_service_pb";
import { cx } from "../lib/cx";
import { filterGroupItems, normalizeUrlTestTimeMs } from "./groupFilter";
import styles from "./GroupsView.module.css";

const LONG_PRESS_DELAY = 500;
const LONG_PRESS_MOVE_LIMIT = 10;

interface NodeDetailTarget {
  groupTag: string;
  itemTag: string;
}

export function GroupsView() {
  const api = useApi();
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const groups = useStream(api.groups);
  const [detailTarget, setDetailTarget] = useState<NodeDetailTarget | null>(null);

  const detailGroup =
    detailTarget !== null
      ? (groups.data.groups.find((group) => group.tag === detailTarget.groupTag) ?? null)
      : null;
  const detailItem =
    detailGroup !== null
      ? (detailGroup.items.find((item) => item.tag === detailTarget?.itemTag) ?? null)
      : null;

  const detail = detailGroup && detailItem && (
    <NodeDetailShell
      group={detailGroup}
      item={detailItem}
      onClose={() => setDetailTarget(null)}
    />
  );

  if (isMobile && detail) {
    return detail;
  }

  return (
    <div className="page">
      <PageHeader title={t("Groups")} />
      <StreamStates
        snapshot={groups}
        loaded={groups.data.loaded}
        empty={groups.data.groups.length === 0}
        emptyIcon="folder"
        emptyMessage={t("Empty groups")}
      />
      {groups.data.groups.map((group) => (
        <GroupCard
          key={group.tag}
          group={group}
          onOpenDetail={(itemTag) => setDetailTarget({ groupTag: group.tag, itemTag })}
        />
      ))}
      {detail}
    </div>
  );
}

function NodeDetailShell(props: { group: Group; item: GroupItem; onClose: () => void }) {
  const api = useApi();
  const { t, language } = useI18n();
  const now = useNow(30_000);
  const [testing, setTesting] = useState(false);
  const [selected, setPendingSelection] = usePendingValue(props.group.selected);
  const { group, item } = props;
  const isSelected = item.tag === selected;
  const testTimeMs = normalizeUrlTestTimeMs(item.urlTestTime);

  const runURLTest = () => {
    setTesting(true);
    api
      .urlTest(item.tag)
      .catch(showError)
      .finally(() => setTesting(false));
  };

  const selectNode = () => {
    if (!group.selectable || isSelected) {
      return;
    }
    setPendingSelection(item.tag);
    api.selectOutbound(group.tag, item.tag).catch((error: unknown) => {
      setPendingSelection(null);
      showError(error);
    });
  };

  const accessory = isSelected ? (
    <Badge tone="accent">{t("Selected")}</Badge>
  ) : item.urlTestDelay > 0 ? (
    <Badge tone={urlTestDelayTone(item.urlTestDelay)}>{item.urlTestDelay}ms</Badge>
  ) : undefined;

  return (
    <DetailShell
      backLabel={t("Groups")}
      title={item.tag}
      accessory={accessory}
      onClose={props.onClose}
    >
      <DetailSection title={t("Details")}>
        <DataLine label={t("Name")} value={<CopyValue value={item.tag} />} mono />
        <DataLine label={t("Type")} value={proxyDisplayType(item.type)} />
        <DataLine label={t("Group")} value={`${group.tag} (${proxyDisplayType(group.type)})`} />
        <DataLine label={t("Status")} value={isSelected ? t("Selected") : t("Not selected")} />
      </DetailSection>

      <DetailSection title={t("URL test")}>
        <DataLine
          label={t("Latency")}
          value={
            item.urlTestDelay > 0 ? (
              <Badge tone={urlTestDelayTone(item.urlTestDelay)}>{item.urlTestDelay}ms</Badge>
            ) : (
              t("Not tested")
            )
          }
        />
        {testTimeMs !== null && (
          <DataLine
            label={t("Last tested")}
            value={`${formatDateTime(testTimeMs, language)} (${formatRelativeTime(testTimeMs, now, language)})`}
          />
        )}
      </DetailSection>

      <div className={cx("row-actions", styles.detailActions)}>
        <Button onClick={runURLTest} disabled={testing}>
          {testing ? <Spinner /> : <Icon name="speed" size={13} />}
          {t("URL test")}
        </Button>
        {group.selectable && !isSelected && (
          <Button variant="primary" onClick={selectNode}>
            <Icon name="check" size={13} />
            {t("Select")}
          </Button>
        )}
      </div>
    </DetailShell>
  );
}

function GroupCard(props: { group: Group; onOpenDetail: (itemTag: string) => void }) {
  const api = useApi();
  const { t } = useI18n();
  const group = props.group;
  const [testing, setTesting] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [search, setSearch] = useState("");
  const cardRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [expanded, setExpandOverride] = usePendingValue(group.isExpand);
  const [selected, setPendingSelection] = usePendingValue(group.selected);

  const closeSearch = () => {
    setSearchOpen(false);
    searchInputRef.current?.blur();
  };

  useDismiss(searchRef, searchOpen && search === "", closeSearch);
  useDismiss(cardRef, searchOpen && search !== "", closeSearch);

  const isExpanded = searchOpen || expanded;
  const visibleItems = useMemo(
    () => (searchOpen ? filterGroupItems(group.items, search) : group.items),
    [group.items, search, searchOpen],
  );

  useEffect(() => {
    if (searchOpen) {
      searchInputRef.current?.focus();
    }
  }, [searchOpen]);

  const toggleExpand = () => {
    const next = !expanded;
    setExpandOverride(next);
    api.setGroupExpand(group.tag, next).catch(() => setExpandOverride(null));
  };

  const runURLTest = () => {
    setTesting(true);
    api
      .urlTest(group.tag)
      .catch(showError)
      .finally(() => setTesting(false));
  };

  const selectItem = (item: GroupItem) => {
    if (!group.selectable || item.tag === selected) {
      return;
    }
    setPendingSelection(item.tag);
    api.selectOutbound(group.tag, item.tag).catch((error: unknown) => {
      setPendingSelection(null);
      showError(error);
    });
  };

  return (
    <div ref={cardRef} className={cx(styles.groupCard, isExpanded && styles.expanded)}>
      <Card
        title={
          <>
            {group.tag}
            <span style={{ marginLeft: 8, color: "var(--text-faint)", fontWeight: 500 }}>
              {proxyDisplayType(group.type)}
            </span>
          </>
        }
        actions={
          <>
            <Badge>
              {visibleItems.length !== group.items.length
                ? `${visibleItems.length}/${group.items.length}`
                : group.items.length}
            </Badge>
            <div
              ref={searchRef}
              className={cx(styles.searchSlot, searchOpen && styles.searchOpen)}
              onTransitionEnd={(event) => {
                if (event.target === event.currentTarget && event.propertyName === "width" && !searchOpen) {
                  setSearch("");
                }
              }}
            >
              <IconButton
                className={styles.searchTrigger}
                title={t("Search")}
                tabIndex={searchOpen ? -1 : 0}
                aria-hidden={searchOpen}
                onClick={() => {
                  setSearch("");
                  setSearchOpen(true);
                }}
              >
                <Icon name="search" />
              </IconButton>
              <div className={styles.searchField}>
                <SearchInput
                  inputRef={searchInputRef}
                  value={search}
                  tabIndex={searchOpen ? 0 : -1}
                  onChange={setSearch}
                />
              </div>
            </div>
            <IconButton title={t("URL test")} onClick={runURLTest} disabled={testing}>
              {testing ? <Spinner /> : <Icon name="speed" />}
            </IconButton>
            <IconButton
              title={isExpanded ? t("Collapse") : t("Expand")}
              disabled={searchOpen}
              onClick={toggleExpand}
            >
              <Icon name={isExpanded ? "expand_less" : "expand_more"} />
            </IconButton>
          </>
        }
      >
        {isExpanded ? (
          visibleItems.length > 0 ? (
            <div className={styles.groupItems}>
              {visibleItems.map((item) => (
                <GroupItemCard
                  key={item.tag}
                  item={item}
                  selectable={group.selectable}
                  selected={item.tag === selected}
                  onSelect={() => selectItem(item)}
                  onShowDetail={() => props.onOpenDetail(item.tag)}
                />
              ))}
            </div>
          ) : (
            <div className={styles.emptySearch}>{t("No matching nodes")}</div>
          )
        ) : (
          <div className={styles.groupDots}>
            {group.items.map((item) => {
              const tone = item.urlTestDelay > 0 ? urlTestDelayTone(item.urlTestDelay) : "";
              return (
                <span
                  key={item.tag}
                  className={cx(styles.groupDot, styles[tone], item.tag === selected && styles.selected)}
                  title={`${item.tag}${item.urlTestDelay > 0 ? ` (${item.urlTestDelay}ms)` : ""}`}
                />
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}

function GroupItemCard(props: {
  item: GroupItem;
  selectable: boolean;
  selected: boolean;
  onSelect: () => void;
  onShowDetail: () => void;
}) {
  const api = useApi();
  const { t } = useI18n();
  const item = props.item;
  const pressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const openedByPressRef = useRef(false);
  const touchPressRef = useRef(false);
  const menu = useContextMenu(
    <>
      <MenuItem icon="info" onSelect={props.onShowDetail}>
        {t("Details")}
      </MenuItem>
      <MenuItem icon="speed" onSelect={() => api.urlTest(item.tag).catch(showError)}>
        {t("URL test")}
      </MenuItem>
      {props.selectable && !props.selected && (
        <MenuItem icon="check" onSelect={props.onSelect}>
          {t("Select")}
        </MenuItem>
      )}
    </>,
  );

  const cancelLongPress = () => {
    if (pressRef.current !== null) {
      window.clearTimeout(pressRef.current.timer);
      pressRef.current = null;
    }
  };

  useEffect(
    () => () => {
      if (pressRef.current !== null) {
        window.clearTimeout(pressRef.current.timer);
      }
    },
    [],
  );

  const onPointerDown: PointerEventHandler<HTMLButtonElement> = (event) => {
    openedByPressRef.current = false;
    cancelLongPress();
    touchPressRef.current = event.pointerType !== "mouse";
    if (!touchPressRef.current) {
      return;
    }
    const x = event.clientX;
    const y = event.clientY;
    pressRef.current = {
      x,
      y,
      timer: window.setTimeout(() => {
        pressRef.current = null;
        openedByPressRef.current = true;
        props.onShowDetail();
      }, LONG_PRESS_DELAY),
    };
  };

  const onPointerMove: PointerEventHandler<HTMLButtonElement> = (event) => {
    const press = pressRef.current;
    if (
      press !== null &&
      (Math.abs(event.clientX - press.x) > LONG_PRESS_MOVE_LIMIT ||
        Math.abs(event.clientY - press.y) > LONG_PRESS_MOVE_LIMIT)
    ) {
      cancelLongPress();
    }
  };

  const onClickCapture: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (openedByPressRef.current) {
      openedByPressRef.current = false;
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const onContextMenu: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (touchPressRef.current) {
      event.preventDefault();
      return;
    }
    cancelLongPress();
    menu.triggerProps.onContextMenu(event);
  };

  return (
    <>
      <button
        type="button"
        className={cx(styles.groupItem, props.selected && styles.selected)}
        title={item.tag}
        onClick={props.onSelect}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={cancelLongPress}
        onPointerCancel={cancelLongPress}
        onClickCapture={onClickCapture}
        onContextMenu={onContextMenu}
      >
        <span className={styles.itemTag}>{item.tag}</span>
        <span className={styles.itemMeta}>
          <span>{proxyDisplayType(item.type)}</span>
          {item.urlTestDelay > 0 && (
            <span className={cx(styles.delayText, styles[urlTestDelayTone(item.urlTestDelay)])}>
              {item.urlTestDelay}ms
            </span>
          )}
        </span>
      </button>
      {menu.element}
    </>
  );
}
