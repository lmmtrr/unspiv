use std::collections::HashMap;

use yaml_rust2::Event;
use yaml_rust2::parser::{EventReceiver, Parser};

pub(crate) const GAME_OBJECT: u32 = 1;
pub(crate) const TRANSFORM: u32 = 4;
pub(crate) const MATERIAL: u32 = 21;
pub(crate) const MESH_RENDERER: u32 = 23;
pub(crate) const MESH_FILTER: u32 = 33;
pub(crate) const ANIMATION_CLIP: u32 = 74;
pub(crate) const SKINNED_MESH_RENDERER: u32 = 137;
pub(crate) const RECT_TRANSFORM: u32 = 224;

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Node {
    Text(String),
    List(Vec<Node>),
    Map(HashMap<String, Node>),
}

const EMPTY: &Node = &Node::Text(String::new());

impl Node {
    pub(crate) fn get(&self, key: &str) -> &Node {
        match self {
            Node::Map(map) => map.get(key).unwrap_or(EMPTY),
            _ => EMPTY,
        }
    }

    pub(crate) fn at(&self, path: &[&str]) -> &Node {
        path.iter().fold(self, |node, key| node.get(key))
    }

    pub(crate) fn text(&self) -> &str {
        match self {
            Node::Text(text) => text,
            _ => "",
        }
    }

    pub(crate) fn list(&self) -> &[Node] {
        match self {
            Node::List(list) => list,
            _ => &[],
        }
    }

    pub(crate) fn entries(&self) -> Vec<(&str, &Node)> {
        match self {
            Node::Map(map) => map.iter().map(|(key, value)| (key.as_str(), value)).collect(),
            Node::List(list) => list
                .iter()
                .flat_map(|item| match item {
                    Node::Map(map) if map.contains_key("first") => {
                        let first = item.get("first");
                        let name = if let Node::Map(_) = first { first.get("name") } else { first };
                        vec![(name.text(), item.get("second"))]
                    }
                    _ => item.entries(),
                })
                .collect(),
            Node::Text(_) => Vec::new(),
        }
    }

    pub(crate) fn number(&self) -> Option<f32> {
        self.text().trim().parse().ok()
    }

    pub(crate) fn numbers<const N: usize>(&self, keys: [&str; N], default: f32) -> [f32; N] {
        keys.map(|key| self.get(key).number().unwrap_or(default))
    }
}

enum Open {
    List(Vec<Node>),
    Map(HashMap<String, Node>, Option<String>),
}

#[derive(Default)]
struct Builder {
    stack: Vec<Open>,
    root: Option<Node>,
}

impl Builder {
    fn push(&mut self, node: Node) {
        match self.stack.last_mut() {
            None => self.root = Some(node),
            Some(Open::List(list)) => list.push(node),
            Some(Open::Map(map, key)) => match key.take() {
                Some(key) => {
                    map.insert(key, node);
                }
                None => *key = Some(node.text().to_string()),
            },
        }
    }
}

impl EventReceiver for Builder {
    fn on_event(&mut self, event: Event) {
        match event {
            Event::Scalar(text, ..) => self.push(Node::Text(text)),
            Event::Alias(_) => self.push(Node::Text(String::new())),
            Event::SequenceStart(..) => self.stack.push(Open::List(Vec::new())),
            Event::MappingStart(..) => self.stack.push(Open::Map(HashMap::new(), None)),
            Event::SequenceEnd | Event::MappingEnd => {
                let node = match self.stack.pop() {
                    Some(Open::List(list)) => Node::List(list),
                    Some(Open::Map(map, _)) => Node::Map(map),
                    None => return,
                };
                self.push(node);
            }
            _ => {}
        }
    }
}

pub(crate) fn parse(text: &str) -> Option<Node> {
    let mut builder = Builder::default();
    Parser::new_from_str(text).load(&mut builder, false).ok()?;
    builder.root
}

pub(crate) struct Object {
    pub(crate) class: u32,
    pub(crate) id: String,
    pub(crate) body: Node,
}

pub(crate) fn objects(text: &str, classes: &[u32]) -> Vec<Object> {
    let mut starts: Vec<usize> = text.match_indices("--- !u!").map(|(i, _)| i).filter(|&i| i == 0 || text.as_bytes()[i - 1] == b'\n').collect();
    starts.push(text.len());
    starts
        .windows(2)
        .filter_map(|range| {
            let (head, body) = text[range[0]..range[1]].split_once('\n')?;
            let (class, id) = head.strip_prefix("--- !u!")?.split_once(" &")?;
            let class = class.trim().parse().ok().filter(|class| classes.contains(class))?;
            let id = id.split_whitespace().next()?.to_string();
            let Node::Map(root) = parse(body)? else { return None };
            Some(Object { class, id, body: root.into_values().next()? })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{GAME_OBJECT, MATERIAL, objects};

    const TEXT: &str = r#"%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &-12 stripped
GameObject:
  m_Name: "\u4E0A"
  guid: 12345678901234567890123456789012e1
  m_Ref: {fileID: 0010, guid: 0e1,
    type: 3}
--- !u!21 &7
Material:
  m_Floats:
  - _A: 1
  - first:
      name: _B
    second: -Infinity
  m_List: []
--- !u!4 &8
Transform:
  x: 1
"#;

    #[test]
    fn keeps_scalars_as_written() {
        let found = objects(TEXT, &[GAME_OBJECT, MATERIAL]);
        assert_eq!(found.iter().map(|o| (o.class, o.id.as_str())).collect::<Vec<_>>(), [(1, "-12"), (21, "7")]);
        let object = &found[0].body;
        assert_eq!(object.get("m_Name").text(), "上");
        assert_eq!(object.get("guid").text(), "12345678901234567890123456789012e1");
        assert_eq!(object.at(&["m_Ref", "fileID"]).text(), "0010");
        assert_eq!(object.at(&["m_Ref", "type"]).number(), Some(3.0));
        let mut floats: Vec<_> = found[1].body.get("m_Floats").entries().into_iter().map(|(k, v)| (k, v.number())).collect();
        floats.sort_by(|a, b| a.0.cmp(b.0));
        assert_eq!(floats, [("_A", Some(1.0)), ("_B", Some(f32::NEG_INFINITY))]);
        assert!(found[1].body.get("m_List").list().is_empty());
        assert_eq!(object.at(&["missing", "key"]).text(), "");
    }
}
