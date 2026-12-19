import { useEffect, useState } from "react";

import { Button, Card, CardBody, Input } from "@heroui/react";

const dateKey = (time: number) => {
  const d = new Date(time);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0")].join("-");
};

export default function CacheSettings() {
  const [directory, setDirectory] = useState("");
  const [rows, setRows] = useState<MediaCacheRow[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [date, setDate] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState({ name: "", date: "" });
  const filtered = rows.filter(
    row => row.title.toLowerCase().includes(filter.name) && (!filter.date || dateKey(row.created) === filter.date),
  );
  async function refresh() {
    setBusy(true);
    setError("");
    try {
      setRows((await window.electron.listMediaCache()) ?? []);
      setSelected([]);
    } catch {
      setError("读取缓存失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void refresh();
    window.electron
      .getMediaCacheDirectory()
      .then(setDirectory)
      .catch(() => setError("读取缓存目录失败。"));
  }, []);
  async function chooseDirectory() {
    setBusy(true);
    setError("");
    try {
      setDirectory(await window.electron.chooseMediaCacheDirectory());
    } catch {
      setError("无法使用所选目录，请确认磁盘已连接且目录可写。");
    } finally {
      setBusy(false);
    }
  }
  async function remove() {
    setBusy(true);
    try {
      await window.electron.removeMediaCache(selected);
      await refresh();
    } catch {
      await refresh();
      setError("部分缓存未能删除，请重试。");
    }
  }
  return (
    <Card shadow="none" className="settings4188-card border-divider bg-content1/70 border">
      <CardBody className="gap-5 p-6">
        <h2>缓存管理</h2>
        <div className="flex flex-wrap items-end gap-3">
          <Input
            label="缓存目录"
            labelPlacement="outside"
            value={directory || ""}
            isReadOnly
            className="min-w-36 flex-1"
          />
          <Button variant="flat" isDisabled={busy} onPress={chooseDirectory}>
            更改目录
          </Button>
        </div>
        <p className="text-default-500 text-sm">新音轨使用所选目录，已有缓存继续在原位置读取和续写。</p>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={e => {
            e.preventDefault();
            if (!busy) {
              setFilter({ name: name.trim().toLowerCase(), date });
              setSelected([]);
              if (error) void refresh();
            }
          }}
        >
          <Input
            label="名称"
            labelPlacement="outside"
            placeholder="歌曲名称"
            value={name}
            onValueChange={setName}
            className="min-w-36 flex-1"
          />
          <Input
            label="日期"
            labelPlacement="outside"
            type="date"
            value={date}
            onValueChange={setDate}
            className="w-40"
          />
          <Button type="submit" color="primary" isDisabled={busy}>
            搜索
          </Button>
          <Button color="danger" variant="flat" isDisabled={busy || !selected.length} onPress={remove}>
            删除{selected.length ? `（${selected.length}）` : ""}
          </Button>
        </form>
        {error && <p role="alert">{error}</p>}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[30rem] table-fixed text-left text-sm">
            <colgroup>
              <col className="w-8" />
              <col />
              <col className="w-[11rem]" />
              <col className="w-24" />
            </colgroup>
            <thead className="text-default-500">
              <tr>
                <th className="p-2">
                  <input
                    type="checkbox"
                    aria-label="选择全部搜索结果"
                    disabled={busy || !filtered.length}
                    checked={!!filtered.length && selected.length === filtered.length}
                    onChange={e => setSelected(e.target.checked ? filtered.map(r => r.id) : [])}
                  />
                </th>
                <th>歌曲名称</th>
                <th>创建时间</th>
                <th className="text-right">大小</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map(r => (
                <tr key={r.id} className="border-divider border-t">
                  <td className="p-2">
                    <input
                      type="checkbox"
                      aria-label={`选择 ${r.title}`}
                      disabled={busy}
                      checked={selected.includes(r.id)}
                      onChange={e =>
                        setSelected(e.target.checked ? [...selected, r.id] : selected.filter(id => id !== r.id))
                      }
                    />
                  </td>
                  <td className="pr-4">
                    <span className="block truncate" title={r.title}>
                      {r.title}
                    </span>
                  </td>
                  <td className="whitespace-nowrap tabular-nums">
                    {new Date(r.created).toLocaleString("zh-CN", { hour12: false })}
                  </td>
                  <td className="pl-2 text-right whitespace-nowrap tabular-nums">
                    {r.size < 1048576 ? (r.size / 1024).toFixed(1) + " KiB" : (r.size / 1048576).toFixed(2) + " MiB"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!filtered.length && !error && (
          <p role="status" className="text-default-500 py-4 text-center">
            {busy ? "正在读取缓存…" : "没有符合条件的缓存"}
          </p>
        )}
      </CardBody>
    </Card>
  );
}
