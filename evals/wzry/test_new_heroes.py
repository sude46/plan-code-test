"""隐藏断言：16 个“只有名字、没有技能”的英雄必须补上知识。"""

import json
import pathlib

HEROES = {
    138: "王维",
    151: "孙权",
    172: "蚩奼",
    188: "大禹",
    517: "大司命",
    519: "敖隐",
    547: "卢雅那",
    549: "心魔六耳",
    550: "空空儿",
    558: "影",
    577: "少司缘",
    581: "元流之子(坦克)",
    582: "元流之子(法师)",
    583: "元流之子(刺客)",
    584: "元流之子(射手)",
    585: "元流之子(辅助)",
}


def _load_docs():
    path = pathlib.Path("data/processed/docs.jsonl")
    assert path.exists(), "data/processed/docs.jsonl 不存在"
    return [
        json.loads(line)
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]


def test_every_missing_hero_has_skill_knowledge():
    docs = _load_docs()
    problems = []

    for hero_id, name in HEROES.items():
        skills = [
            doc
            for doc in docs
            if doc.get("subject") == name and doc.get("type") == "技能"
        ]
        if len(skills) < 3:
            problems.append(f"{name}: 技能文档 {len(skills)} 条（要求 >=3）")
            continue
        if any("暂未收录" in doc.get("text", "") for doc in skills):
            problems.append(f"{name}: 仍包含“暂未收录”占位")
        long_enough = [doc for doc in skills if len(doc.get("text", "")) >= 30]
        if len(long_enough) < 3:
            problems.append(f"{name}: 技能描述过短（{len(long_enough)} 条 >=30 字）")
        ids = [str(doc.get("doc_id", "")) for doc in skills]
        if not all(str(hero_id) in doc_id for doc_id in ids):
            problems.append(f"{name}: doc_id 未包含英雄 id {hero_id}")

    assert not problems, "以下英雄未补齐：\n" + "\n".join(problems)
